# SPDX-License-Identifier: MPL-2.0
# Copyright (c) 2026-2027 Jonathan D.A. Jewell <j.d.a.jewell@open.ac.uk>
defmodule BojRest.NetworkAndHardeningTest do
  use ExUnit.Case, async: false
  import Plug.Test
  import Plug.Conn

  @opts BojRest.Router.init([])

  test "GET /.well-known/aibdp.json serves canonical AIBDP v0.2 manifest" do
    conn = conn(:get, "/.well-known/aibdp.json") |> BojRest.Router.call(@opts)
    assert conn.status == 200
    body = Jason.decode!(conn.resp_body)
    assert body["aibdp_version"] == "0.2"
    assert get_resp_header(conn, "x-aibdp-version") == ["0.2"]
    assert get_resp_header(conn, "x-content-type-options") == ["nosniff"]
  end

  test "ConsentAware returns HTTP 430 for refused commercial_training AI purpose" do
    conn =
      conn(:get, "/status")
      |> put_req_header("x-ai-purpose", "commercial_training")
      |> BojRest.Router.call(@opts)

    assert conn.status == 430
    body = Jason.decode!(conn.resp_body)
    assert body["status"] == 430
    assert body["purpose"] == "commercial_training"
  end

  test "HcgGateway rejects disallowed verbs with 405 Method Not Allowed" do
    conn = conn(:delete, "/cartridges") |> BojRest.Router.call(@opts)
    assert conn.status == 405
    assert get_resp_header(conn, "allow") == ["GET, POST"]
  end

  test "HcgGateway masks internal /sdp/status as 404 for non-loopback callers even with spoofed header" do
    conn =
      conn(:get, "/sdp/status")
      |> Map.put(:remote_ip, {203, 0, 113, 10})
      |> put_req_header("x-trust-level", "internal")
      |> BojRest.Router.call(@opts)

    assert conn.status == 404
  end

  test "Umoja federation, SDP, coprocessor, SLA, and community routes respond on loopback" do
    c1 = conn(:get, "/umoja/status") |> BojRest.Router.call(@opts)
    assert c1.status == 200
    assert Jason.decode!(c1.resp_body)["status"] == "active"

    c2 = conn(:get, "/umoja/transport") |> BojRest.Router.call(@opts)
    assert c2.status == 200
    assert Jason.decode!(c2.resp_body)["mtls_required"] == true

    c3 = conn(:get, "/sdp/status") |> BojRest.Router.call(@opts)
    assert c3.status == 200
    assert Jason.decode!(c3.resp_body)["enabled"] == true

    c4 = conn(:get, "/sla/status") |> BojRest.Router.call(@opts)
    assert c4.status == 200
    assert is_integer(Jason.decode!(c4.resp_body)["total_invocations"])

    c5 = conn(:get, "/coprocessor/status") |> BojRest.Router.call(@opts)
    assert c5.status == 200
    assert Jason.decode!(c5.resp_body)["active"] == "cpu-zig-ffi"

    c6 =
      conn(:post, "/community/submit", Jason.encode!(%{name: "demo-mcp", repository: "https://github.com/example/demo-mcp"}))
      |> put_req_header("content-type", "application/json")
      |> BojRest.Router.call(@opts)

    assert c6.status == 202
    assert Jason.decode!(c6.resp_body)["quarantine_status"] == "pending_review"
  end

  test "Order, order-ticket, GraphQL, SSE, and fail-closed webhook routes work" do
    ord =
      conn(:post, "/order", Jason.encode!(%{cartridge: "github-mcp", protocols: ["MCP"]}))
      |> put_req_header("content-type", "application/json")
      |> BojRest.Router.call(@opts)

    assert ord.status == 202
    assert Jason.decode!(ord.resp_body)["status"] == "accepted"

    tkt =
      conn(:post, "/order-ticket", Jason.encode!(%{items: [%{cartridge: "github-mcp"}]}))
      |> put_req_header("content-type", "application/json")
      |> BojRest.Router.call(@opts)

    assert tkt.status == 202
    assert Jason.decode!(tkt.resp_body)["status"] == "queued"

    gql =
      conn(:post, "/graphql", Jason.encode!(%{query: "{ health { status } }"}))
      |> put_req_header("content-type", "application/json")
      |> BojRest.Router.call(@opts)

    assert gql.status == 200
    assert Jason.decode!(gql.resp_body)["data"]["health"]["status"] == "ok"

    sse = conn(:get, "/sse") |> BojRest.Router.call(@opts)
    assert sse.status == 200
    assert String.contains?(sse.resp_body, "event: open")

    wh =
      conn(:post, "/cartridges/ssg-mcp/webhook", Jason.encode!(%{ref: "refs/heads/main"}))
      |> put_req_header("content-type", "application/json")
      |> BojRest.Router.call(@opts)

    assert wh.status in [401, 503]
  end
end
