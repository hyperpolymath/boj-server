# SPDX-License-Identifier: MPL-2.0
# Copyright (c) Jonathan D.A. Jewell <j.d.a.jewell@open.ac.uk>
defmodule BojRest.Router do
  @moduledoc """
  Plug router for the five HTTP endpoints:

      GET  /health                    — liveness + cartridge count
      GET  /menu                      — full cartridge catalogue (name/domain/tier/description)
      GET  /cartridges                — cartridge name list
      GET  /cartridge/:name           — single cartridge metadata (cartridge.json contents)
      POST /cartridge/:name/invoke    — dispatch a tool call to a cartridge

  Dispatch on POST /invoke branches on the cartridge manifest:
    - cart["ffi"] present  → BojRest.Invoker   (Zig .so via boj-invoke CLI)
    - cart["ffi"] absent   → BojRest.JsInvoker (mod.js via Deno runner)

  Caller auth uses the `X-Trust-Level` header set by the gateway sidecar:
    - `"internal"` / `"authenticated"` satisfies cartridges that need credentials
    - `"public"` / absent satisfies only `auth.method: "none"` cartridges
  Loopback callers bypass enforcement (local dev / mcp-bridge).
  `X-Node-Identity` is logged for audit purposes when present.
  See `BojRest.TrustPolicy` and docs/AUTH-DESIGN.adoc for full topology.
  """
  use Plug.Router
  require Logger

  plug BojRest.Plugs.HcgGateway
  plug BojRest.Plugs.ConsentAware
  plug :match
  plug Plug.Parsers, parsers: [:json], pass: ["application/json"], json_decoder: Jason
  plug :dispatch

  @version Mix.Project.config()[:version]

  # Node's X25519 public key — callers use this to encrypt per-invocation
  # credentials (Option A, docs/AUTH-DESIGN.adoc).
  get "/.well-known/boj-node-pubkey" do
    pub_b64 = Base.url_encode64(BojRest.NodeKey.public_key(), padding: false)
    json(conn, 200, %{pubkey: pub_b64, algorithm: "x25519", version: 1})
  end

  get "/.well-known/aibdp.json" do
    json(conn, 200, BojRest.Plugs.ConsentAware.manifest())
  end

  get "/health" do
    body =
      %{
        status: "ok",
        version: @version,
        cartridges_loaded: length(BojRest.Catalog.list())
      }
    json(conn, 200, body)
  end

  get "/status" do
    carts = BojRest.Catalog.list()
    body =
      %{
        status: "ok",
        version: @version,
        cartridges_total: length(carts),
        cartridges_ready: Enum.count(carts, fn c -> Map.get(c, "available", false) end),
        hcg_enforced: true,
        aibdp_version: "0.2"
      }
    json(conn, 200, body)
  end

  get "/matrix" do
    carts = BojRest.Catalog.list()
    by_domain =
      Enum.group_by(carts, fn c -> Map.get(c, "domain", "uncategorized") end, fn c ->
        %{
          name: Map.get(c, "name"),
          protocols: Map.get(c, "protocols", []),
          available: Map.get(c, "available", false),
          tier: Map.get(c, "tier", "Teranga")
        }
      end)

    json(conn, 200, %{domains: by_domain, total: length(carts)})
  end

  get "/menu" do
    carts = BojRest.Catalog.list()

    # `available` is the catalog's load-bearing truth claim: true ONLY when the
    # cartridge is built and its tools return real results (verified in CI by the
    # truthfulness invariant). The default is false — a cartridge must opt in by
    # asserting `"available": true` in its cartridge.json, never the reverse —
    # so a newly-catalogued stub is never advertised as working by omission.
    summary_of = fn c ->
      %{
        name: Map.get(c, "name"),
        version: Map.get(c, "version"),
        domain: Map.get(c, "domain"),
        protocols: Map.get(c, "protocols", []),
        status: Map.get(c, "status", "catalogued"),
        available: Map.get(c, "available", false),
        description: Map.get(c, "description")
      }
    end

    # Group by the cartridge's declared tier (Teranga / Shield / Ayo),
    # case-folded, into the tiered MenuResponse shape openapi.yaml documents
    # and the mcp-bridge offline menu already uses.
    tier_of = fn c -> c |> Map.get("tier", "") |> to_string() |> String.downcase() end
    grouped = Enum.group_by(carts, tier_of, summary_of)

    json(conn, 200, %{
      tier_teranga: Map.get(grouped, "teranga", []),
      tier_shield: Map.get(grouped, "shield", []),
      tier_ayo: Map.get(grouped, "ayo", []),
      summary: %{
        total: length(carts),
        ready: Enum.count(carts, fn c -> Map.get(c, "available", false) end),
        mounted: length(carts)
      }
    })
  end

  get "/cartridges" do
    names = BojRest.Catalog.list() |> Enum.map(&Map.get(&1, "name"))
    json(conn, 200, %{cartridges: names, count: length(names)})
  end

  get "/cartridge/:name" do
    case BojRest.Catalog.get(name) do
      {:ok, cart} -> json(conn, 200, cart)
      :not_found -> json(conn, 404, %{error: "unknown-cartridge", cartridge: name})
    end
  end

  post "/cartridge/:name/invoke" do
    case BojRest.Catalog.get(name) do
      {:ok, cart} ->
        body = conn.body_params || %{}
        # Accept both canonical ("tool"/"arguments") and echidna-style
        # ("operation"/"params") field names so callers need not adapt.
        tool = Map.get(body, "tool") || Map.get(body, "operation")
        args = Map.get(body, "arguments") || Map.get(body, "params") || %{}
        is_local = loopback?(conn.remote_ip)
        trust_level = conn |> get_req_header("x-trust-level") |> List.first()
        node_id = conn |> get_req_header("x-node-identity") |> List.first()

        if node_id, do: Logger.info("BoJ invoke caller=#{node_id} cart=#{name} tool=#{inspect(tool)}")

        with false <- is_nil(tool),
             :ok <- check_trust(cart, trust_level, is_local),
             {:ok, creds} <- BojRest.CredentialDecryptor.extract_for(cart, body, is_local) do
          t0 = System.monotonic_time(:millisecond)
          res = dispatch(cart, tool, args, creds)
          elapsed = max(0, System.monotonic_time(:millisecond) - t0)
          BojRest.NetworkState.record_invocation(name, match?({:ok, _}, res), elapsed)

          case res do
            {:ok, data} ->
              json(conn, 200, data)

            {:error, info} ->
              json(conn, 500, %{
                error: "invocation-failed",
                cartridge: name,
                tool: tool,
                info: info
              })
          end
        else
          true ->
            json(conn, 400, %{error: "missing-tool-field", cartridge: name})

          {:error, :forbidden, required} ->
            json(conn, 403, %{
              error: "forbidden",
              detail: "insufficient-trust",
              required: to_string(required)
            })

          {:error, reason} ->
            json(conn, 403, %{error: "credential-error", detail: reason})
        end

      :not_found ->
        json(conn, 404, %{error: "unknown-cartridge", cartridge: name})
    end
  end

  # Server-Sent Events surface for the same unified dispatch. The cartridge
  # ABI is request/response (one boj_cartridge_invoke buffer), so the stream
  # is: `open` → `result`|`error` → `done`. This makes the unified surface
  # genuinely four-protocol (REST + SSE here; gRPC-compat + GraphQL in the
  # per-cartridge Zig adapter).
  post "/cartridge/:name/sse" do
    case BojRest.Catalog.get(name) do
      {:ok, cart} ->
        body = conn.body_params || %{}
        tool = Map.get(body, "tool") || Map.get(body, "operation")
        args = Map.get(body, "arguments") || Map.get(body, "params") || %{}
        is_local = loopback?(conn.remote_ip)
        trust_level = conn |> get_req_header("x-trust-level") |> List.first()
        node_id = conn |> get_req_header("x-node-identity") |> List.first()

        if node_id, do: Logger.info("BoJ SSE caller=#{node_id} cart=#{name} tool=#{inspect(tool)}")

        cond do
          is_nil(tool) ->
            json(conn, 400, %{error: "missing-tool-field", cartridge: name})

          true ->
            with :ok <- check_trust(cart, trust_level, is_local),
                 {:ok, creds} <- BojRest.CredentialDecryptor.extract_for(cart, body, is_local) do
              conn =
                conn
                |> Plug.Conn.put_resp_content_type("text/event-stream")
                |> Plug.Conn.put_resp_header("cache-control", "no-cache")
                |> Plug.Conn.send_chunked(200)

              {:ok, conn} = Plug.Conn.chunk(conn, sse_event("open", %{cartridge: name, tool: tool}))

              event =
                case dispatch(cart, tool, args, creds) do
                  {:ok, data} -> sse_event("result", data)
                  {:error, info} -> sse_event("error", %{error: "invocation-failed", info: info})
                end

              {:ok, conn} = Plug.Conn.chunk(conn, event)
              {:ok, conn} = Plug.Conn.chunk(conn, sse_event("done", %{}))
              conn
            else
              {:error, :forbidden, required} ->
                json(conn, 403, %{error: "forbidden", detail: "insufficient-trust", required: to_string(required)})

              {:error, reason} ->
                json(conn, 403, %{error: "credential-error", detail: reason})
            end
        end

      :not_found ->
        json(conn, 404, %{error: "unknown-cartridge", cartridge: name})
    end
  end

  # ── Umoja Federation, Auto-SDP, Coprocessor, SLA & Community routes ────────

  get "/umoja/status" do
    json(conn, 200, BojRest.NetworkState.umoja_status())
  end

  get "/umoja/transport" do
    json(conn, 200, BojRest.NetworkState.umoja_transport())
  end

  get "/umoja/peers" do
    json(conn, 200, BojRest.NetworkState.umoja_peers())
  end

  post "/umoja/peers" do
    case BojRest.NetworkState.add_umoja_peer(conn.body_params || %{}) do
      {:ok, peer} -> json(conn, 201, peer)
      {:error, reason} -> json(conn, 400, %{error: "invalid-peer", detail: reason})
    end
  end

  get "/sdp/status" do
    json(conn, 200, BojRest.NetworkState.sdp_status())
  end

  get "/coprocessor/status" do
    json(conn, 200, BojRest.NetworkState.coprocessor_status())
  end

  post "/coprocessor/select" do
    backend = Map.get(conn.body_params || %{}, "backend", "")
    case BojRest.NetworkState.select_coprocessor(backend) do
      {:ok, data} -> json(conn, 200, data)
      {:error, reason} -> json(conn, 400, %{error: "invalid-coprocessor", detail: reason})
    end
  end

  get "/sla/status" do
    json(conn, 200, BojRest.NetworkState.sla_status())
  end

  get "/community/submissions" do
    json(conn, 200, BojRest.NetworkState.community_submissions())
  end

  post "/community/submit" do
    case BojRest.NetworkState.submit_community(conn.body_params || %{}) do
      {:ok, submission} -> json(conn, 202, submission)
      {:error, reason} -> json(conn, 400, %{error: "invalid-submission", detail: reason})
    end
  end

  # ── Cartridge lifecycle (internal + stealthed by HCG) ─────────────────────

  post "/cartridge/:name/load" do
    case BojRest.Catalog.load(name) do
      {:ok, cart} -> json(conn, 200, %{status: "loaded", cartridge: Map.get(cart, "name")})
      {:error, reason} -> json(conn, 400, %{error: "load-failed", cartridge: name, detail: inspect(reason)})
    end
  end

  post "/cartridge/:name/unload" do
    case BojRest.Catalog.unload(name) do
      :ok -> json(conn, 200, %{status: "unloaded", cartridge: name})
      :not_found -> json(conn, 404, %{error: "unknown-cartridge", cartridge: name})
    end
  end

  post "/cartridge/:name/reload" do
    case BojRest.Catalog.reload(name) do
      {:ok, cart} -> json(conn, 200, %{status: "reloaded", cartridge: Map.get(cart, "name")})
      {:error, reason} -> json(conn, 400, %{error: "reload-failed", cartridge: name, detail: inspect(reason)})
    end
  end

  # ── Orders, SSE, GraphQL, gRPC-compat & Verified Webhook ──────────────────

  post "/order" do
    case BojRest.NetworkState.submit_order(conn.body_params || %{}) do
      {:ok, order} -> json(conn, 202, order)
      {:error, reason} -> json(conn, 400, %{error: "invalid-order", detail: reason})
    end
  end

  post "/order-ticket" do
    case BojRest.NetworkState.submit_order_ticket(conn.body_params || %{}) do
      {:ok, ticket} -> json(conn, 202, ticket)
      {:error, reason} -> json(conn, 400, %{error: "invalid-order-ticket", detail: reason})
    end
  end

  get "/sse" do
    conn =
      conn
      |> Plug.Conn.put_resp_content_type("text/event-stream")
      |> Plug.Conn.put_resp_header("cache-control", "no-cache")
      |> Plug.Conn.send_chunked(200)

    {:ok, conn} =
      Plug.Conn.chunk(
        conn,
        sse_event("open", %{version: @version, cartridges_loaded: length(BojRest.Catalog.list())})
      )

    {:ok, conn} = Plug.Conn.chunk(conn, sse_event("done", %{}))
    conn
  end

  post "/graphql" do
    query = Map.get(conn.body_params || %{}, "query", "")

    cond do
      not is_binary(query) or String.trim(query) == "" ->
        json(conn, 400, %{errors: [%{message: "missing GraphQL query"}]})

      String.contains?(query, "cartridges") ->
        names = BojRest.Catalog.list() |> Enum.map(&Map.get(&1, "name"))
        json(conn, 200, %{data: %{cartridges: names}})

      String.contains?(query, "health") or String.contains?(query, "status") ->
        json(conn, 200, %{data: %{health: %{status: "ok", version: @version}}})

      true ->
        json(conn, 200, %{data: %{cartridge_count: length(BojRest.Catalog.list()), version: @version}})
    end
  end

  post "/grpc/:service/:method" do
    case BojRest.Catalog.get(service) do
      {:ok, cart} ->
        body = conn.body_params || %{}
        is_local = loopback?(conn.remote_ip)
        trust_level = conn |> get_req_header("x-trust-level") |> List.first()

        with :ok <- check_trust(cart, trust_level, is_local),
             {:ok, creds} <- BojRest.CredentialDecryptor.extract_for(cart, body, is_local) do
          case dispatch(cart, method, body, creds) do
            {:ok, data} -> json(conn, 200, %{service: service, method: method, result: data})
            {:error, info} -> json(conn, 500, %{error: "grpc-invocation-failed", service: service, method: method, info: info})
          end
        else
          {:error, :forbidden, required} ->
            json(conn, 403, %{error: "forbidden", required: to_string(required)})

          {:error, reason} ->
            json(conn, 403, %{error: "credential-error", detail: reason})
        end

      :not_found ->
        json(conn, 404, %{error: "unknown-service", service: service})
    end
  end

  post "/cartridges/ssg-mcp/webhook" do
    secret = System.get_env("SSG_WEBHOOK_SECRET")
    sig = conn |> get_req_header("x-hub-signature-256") |> List.first() || ""

    cond do
      is_nil(secret) or secret == "" ->
        json(conn, 503, %{error: "webhook-secret-unconfigured"})

      not valid_github_sig?(secret, Jason.encode!(conn.body_params || %{}), sig) ->
        json(conn, 401, %{error: "invalid-webhook-signature"})

      true ->
        json(conn, 202, %{status: "accepted", cartridge: "ssg-mcp"})
    end
  end

  match _ do
    json(conn, 404, %{error: "route-not-found", path: conn.request_path})
  end

  defp valid_github_sig?(secret, payload, "sha256=" <> hex) when is_binary(hex) do
    expected = :crypto.mac(:hmac, :sha256, secret, payload) |> Base.encode16(case: :lower)
    Plug.Crypto.secure_compare(expected, String.downcase(hex))
  end

  defp valid_github_sig?(_, _, _), do: false

  # One SSE frame: `event: <name>\ndata: <json>\n\n` (text/event-stream).
  defp sse_event(event, data) do
    "event: #{event}\ndata: #{Jason.encode!(data)}\n\n"
  end

  defp json(conn, status, body) do
    conn
    |> Plug.Conn.put_resp_content_type("application/json")
    |> Plug.Conn.send_resp(status, Jason.encode!(body))
  end

  defp dispatch(cart, tool, args, creds) do
    if Map.has_key?(cart, "ffi") do
      BojRest.Invoker.invoke(cartridge_so_path(cart), tool, args, creds)
    else
      # JsWorkerPool.invoke falls back to JsInvoker.invoke when pool is absent.
      BojRest.JsWorkerPool.invoke(cartridge_mod_path(cart), tool, args, creds)
    end
  end

  defp check_trust(cart, trust_header, is_local) do
    required = BojRest.TrustPolicy.required_exposure(cart)
    if BojRest.TrustPolicy.satisfies?(required, trust_header, is_local) do
      :ok
    else
      {:error, :forbidden, required}
    end
  end

  # True for IPv4 loopback (127.x.x.x) and IPv6 loopback (::1).
  defp loopback?({127, _, _, _}), do: true
  defp loopback?({0, 0, 0, 0, 0, 0, 0, 1}), do: true
  defp loopback?(_), do: false

  # Read .so path directly from the manifest's ffi.so_path field.
  defp cartridge_so_path(cart) do
    root = Application.get_env(:boj_rest, :cartridges_root)
    name = Map.get(cart, "name")
    so_rel = get_in(cart, ["ffi", "so_path"])
    Path.join([root, name, so_rel])
  end

  # mod.js lives at <cartridges_root>/<name>/mod.js by convention.
  defp cartridge_mod_path(cart) do
    root = Application.get_env(:boj_rest, :cartridges_root)
    name = Map.get(cart, "name")
    Path.join([root, name, "mod.js"])
  end
end
