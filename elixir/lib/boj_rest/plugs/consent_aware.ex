# SPDX-License-Identifier: MPL-2.0
# Copyright (c) 2026-2027 Jonathan D.A. Jewell <j.d.a.jewell@open.ac.uk>
defmodule BojRest.Plugs.ConsentAware do
  @moduledoc """
  Vendored Consent-Aware Web (metadatastician/consent-aware-web) Plug.

  Serves `GET /.well-known/aibdp.json`, attaches `Link: </.well-known/aibdp.json>; rel="ai-policy"`
  and `X-AIBDP-Version: 0.2` headers to every response, and enforces HTTP 430
  (Consent Required, `draft-jewell-http-430-consent-required-00`) against AI
  crawlers or callers declaring a refused purpose (`training` on operational
  routes, `commercial_training` globally).
  """
  import Plug.Conn

  @aibdp_version "0.2"
  @well_known_path "/.well-known/aibdp.json"
  @exempt_prefixes ["/.well-known/", "/health", "/healthz", "/robots.txt"]
  @ai_ua_regex ~r/(GPTBot|OAI-SearchBot|ChatGPT-User|Claude-Web|ClaudeBot|anthropic-ai|Google-Extended|CCBot|PerplexityBot|Bytespider|Meta-ExternalAgent|Amazonbot|Applebot-Extended|Omgilibot|Diffbot|cohere-ai|YouBot)/i

  def init(opts), do: opts

  def call(conn, _opts) do
    conn =
      conn
      |> put_resp_header("link", "<#{@well_known_path}>; rel=\"ai-policy\"")
      |> put_resp_header("x-aibdp-version", @aibdp_version)

    cond do
      conn.request_path == @well_known_path and conn.method == "GET" ->
        conn
        |> put_resp_content_type("application/json")
        |> put_resp_header("cache-control", "public, max-age=300")
        |> send_resp(200, Jason.encode!(manifest()))
        |> halt()

      exempt?(conn.request_path) ->
        conn

      true ->
        evaluate_consent(conn)
    end
  end

  defp exempt?(path) do
    Enum.any?(@exempt_prefixes, fn prefix ->
      path == prefix or String.starts_with?(path, prefix)
    end)
  end

  defp evaluate_consent(conn) do
    ua = conn |> get_req_header("user-agent") |> List.first() || ""
    explicit_purpose =
      (conn |> get_req_header("x-ai-purpose") |> List.first()) ||
        (conn |> get_req_header("ai-purpose") |> List.first()) ||
        (conn |> get_req_header("x-purpose") |> List.first())

    is_ai = not is_nil(explicit_purpose) or Regex.match?(@ai_ua_regex, ua)

    if not is_ai do
      conn
    else
      purpose =
        (explicit_purpose || "training")
        |> String.trim()
        |> String.downcase()
        |> String.replace("-", "_")

      refused =
        purpose == "commercial_training" or
          (purpose == "training" and operational_path?(conn.request_path))

      if refused do
        body = %{
          type: "https://consent-aware-web.org/errors/consent-required",
          title: "Consent Required",
          status: 430,
          detail: "AI use for purpose '#{purpose}' is refused on this operational endpoint.",
          purpose: purpose,
          policy_status: "refused",
          aibdp_version: @aibdp_version,
          canonical_uri: "https://boj-server.net/.well-known/aibdp.json",
          contact: "mailto:j.d.a.jewell@open.ac.uk"
        }

        conn
        |> put_resp_content_type("application/problem+json")
        |> put_resp_header("cache-control", "no-store")
        |> put_resp_header("x-aibdp-policy-status", "refused")
        |> send_resp(430, Jason.encode!(body))
        |> halt()
      else
        conn
      end
    end
  end

  defp operational_path?(path) do
    String.starts_with?(path, "/cartridge/") or
      String.starts_with?(path, "/mcp") or
      String.starts_with?(path, "/umoja/") or
      String.starts_with?(path, "/sdp/")
  end

  @doc "Return the canonical AIBDP v0.2 manifest map for boj-server.net."
  def manifest do
    %{
      aibdp_version: @aibdp_version,
      canonical_uri: "https://boj-server.net/.well-known/aibdp.json",
      contact: "mailto:j.d.a.jewell@open.ac.uk",
      policy_uri: "https://github.com/hyperpolymath/boj-server/blob/main/SECURITY.adoc",
      policies: %{
        indexing: %{status: "allowed", scope: "all"},
        summarization: %{status: "allowed", scope: "all"},
        question_answering: %{status: "allowed", scope: "all"},
        embedding: %{status: "allowed", scope: "all"},
        training: %{
          status: "conditional",
          scope: "all",
          exceptions: [
            %{path: "/mcp", status: "refused"},
            %{path: "/cartridge/*", status: "refused"},
            %{path: "/umoja/*", status: "refused"},
            %{path: "/sdp/*", status: "refused"}
          ]
        },
        commercial_training: %{status: "refused", scope: "all"}
      },
      enforcement: %{mechanism: "http_430"}
    }
  end
end
