# SPDX-License-Identifier: MPL-2.0
# Copyright (c) 2026-2027 Jonathan D.A. Jewell <j.d.a.jewell@open.ac.uk>
defmodule BojRest.Plugs.HcgGateway do
  @moduledoc """
  In-process defense-in-depth Plug mirroring vendored `http-capability-gateway`
  (`config/gateway-policy-boj.yaml`, DSL v1):

  1. Global verb governance: only `GET` and `POST` are accepted on the REST
     surface (all other verbs — `PUT`, `DELETE`, `PATCH`, `TRACE`, etc. — are
     rejected fail-closed with `405 Method Not Allowed`).
  2. Untrusted header stripping: non-loopback requests have any client-supplied
     `x-trust-level`, `x-node-identity`, `x-forwarded-client-cert`,
     `x-ssl-client-verify`, and `x-ssl-client-dn` stripped before routing
     (ADR-0004 / Phase A §3 invariant 3).
  3. Stealth 404 masking: internal routes (`/sdp/*`, `/coprocessor/select`,
     `/cartridge/*/load|unload|reload`) return `404` when probed by non-internal
     external callers.
  4. Hardened HTTP response security headers on every response.
  """
  import Plug.Conn

  @global_verbs MapSet.new(["GET", "POST"])
  @untrusted_headers [
    "x-trust-level",
    "x-node-identity",
    "x-forwarded-client-cert",
    "x-ssl-client-verify",
    "x-ssl-client-dn"
  ]
  @stealth_internal_regex ~r{^(/sdp/status|/coprocessor/select|/cartridge/[A-Za-z0-9_.-]+/(load|unload|reload))$}

  def init(opts), do: opts

  def call(conn, _opts) do
    is_local = loopback?(conn.remote_ip)

    conn =
      conn
      |> put_security_headers()
      |> maybe_strip_untrusted_headers(is_local)

    cond do
      not MapSet.member?(@global_verbs, conn.method) ->
        conn
        |> put_resp_header("allow", "GET, POST")
        |> put_resp_content_type("application/json")
        |> send_resp(405, Jason.encode!(%{error: "method-not-allowed", allowed: ["GET", "POST"]}))
        |> halt()

      stealth_denied?(conn, is_local) ->
        conn
        |> put_resp_content_type("application/json")
        |> send_resp(404, Jason.encode!(%{error: "route-not-found"}))
        |> halt()

      true ->
        conn
    end
  end

  defp maybe_strip_untrusted_headers(conn, true), do: conn

  defp maybe_strip_untrusted_headers(conn, false) do
    Enum.reduce(@untrusted_headers, conn, fn header, acc ->
      delete_req_header(acc, header)
    end)
  end

  defp stealth_denied?(conn, true), do: false

  defp stealth_denied?(conn, false) do
    Regex.match?(@stealth_internal_regex, conn.request_path) or
      (conn.request_path == "/umoja/peers" and conn.method == "POST")
  end

  defp put_security_headers(conn) do
    conn
    |> put_resp_header("x-content-type-options", "nosniff")
    |> put_resp_header("x-frame-options", "DENY")
    |> put_resp_header("referrer-policy", "no-referrer")
    |> put_resp_header("strict-transport-security", "max-age=63072000; includeSubDomains; preload")
    |> put_resp_header("x-hcg-enforced", "dsl-v1")
  end

  defp loopback?({127, _, _, _}), do: true
  defp loopback?({0, 0, 0, 0, 0, 0, 0, 1}), do: true
  defp loopback?(_), do: false
end
