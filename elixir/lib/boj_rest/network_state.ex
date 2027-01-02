# SPDX-License-Identifier: MPL-2.0
# Copyright (c) 2026-2027 Jonathan D.A. Jewell <j.d.a.jewell@open.ac.uk>
defmodule BojRest.NetworkState do
  @moduledoc """
  Supervised OTP state holder for BoJ's network, federation (Umoja / ADR-0016),
  Auto-SDP perimeter, coprocessor selection, SLA invocation telemetry, and
  community cartridge submission quarantine (ADR-0008).
  """
  use GenServer

  @valid_transports ~w(mtls-ed25519 udp quic)
  @valid_coprocessors ~w(cpu-zig-ffi gpu-vulkan wasm-sandbox)

  def start_link(opts \\ []) do
    GenServer.start_link(__MODULE__, opts, name: __MODULE__)
  end

  def umoja_status, do: GenServer.call(__MODULE__, :umoja_status)
  def umoja_transport, do: GenServer.call(__MODULE__, :umoja_transport)
  def umoja_peers, do: GenServer.call(__MODULE__, :umoja_peers)
  def add_umoja_peer(peer), do: GenServer.call(__MODULE__, {:add_umoja_peer, peer})

  def sdp_status, do: GenServer.call(__MODULE__, :sdp_status)
  def coprocessor_status, do: GenServer.call(__MODULE__, :coprocessor_status)
  def select_coprocessor(backend), do: GenServer.call(__MODULE__, {:select_coprocessor, backend})

  def sla_status, do: GenServer.call(__MODULE__, :sla_status)
  def record_invocation(cartridge, ok?, latency_ms),
    do: GenServer.cast(__MODULE__, {:record_invocation, cartridge, ok?, latency_ms})

  def community_submissions, do: GenServer.call(__MODULE__, :community_submissions)
  def submit_community(entry), do: GenServer.call(__MODULE__, {:submit_community, entry})
  def submit_order(order), do: GenServer.call(__MODULE__, {:submit_order, order})
  def submit_order_ticket(ticket), do: GenServer.call(__MODULE__, {:submit_order_ticket, ticket})

  @impl true
  def init(_opts) do
    node_id = System.get_env("BOJ_NODE_ID") || "boj-node-local"
    transport = System.get_env("BOJ_UMOJA_TRANSPORT") || "mtls-ed25519"
    bind_ip = Application.get_env(:boj_rest, :bind_ip, "127.0.0.1")

    state = %{
      started_at: DateTime.utc_now() |> DateTime.to_iso8601(),
      node_id: node_id,
      transport: if(transport in @valid_transports, do: transport, else: "mtls-ed25519"),
      bind_ip: bind_ip,
      gossip_rounds: 0,
      peers: %{},
      coprocessor: "cpu-zig-ffi",
      sla: %{total: 0, errors: 0, max_latency_ms: 0, by_cartridge: %{}},
      submissions: [],
      orders: [],
      tickets: []
    }

    {:ok, state}
  end

  @impl true
  def handle_call(:umoja_status, _from, state) do
    peers = Map.values(state.peers)
    resp = %{
      node_id: state.node_id,
      status: "active",
      transport: state.transport,
      gossip_rounds: state.gossip_rounds,
      peer_count: length(peers),
      alive_peers: Enum.count(peers, &(&1.status == "alive"))
    }

    {:reply, resp, state}
  end

  def handle_call(:umoja_transport, _from, state) do
    {:reply,
     %{
       mode: state.transport,
       supported_modes: @valid_transports,
       federation_port: 7746,
       mtls_required: true
     }, state}
  end

  def handle_call(:umoja_peers, _from, state) do
    peers = Map.values(state.peers)
    {:reply, %{peers: peers, count: length(peers)}, state}
  end

  def handle_call({:add_umoja_peer, %{"id" => id, "host" => host, "pubkey" => pubkey} = params}, _from, state)
      when is_binary(id) and id != "" and is_binary(host) and host != "" and is_binary(pubkey) and pubkey != "" do
    port = Map.get(params, "port", 7746)
    peer = %{
      id: id,
      host: host,
      port: port,
      pubkey: pubkey,
      status: "alive",
      added_at: DateTime.utc_now() |> DateTime.to_iso8601()
    }

    new_state = %{state | peers: Map.put(state.peers, id, peer), gossip_rounds: state.gossip_rounds + 1}
    {:reply, {:ok, peer}, new_state}
  end

  def handle_call({:add_umoja_peer, _invalid}, _from, state) do
    {:reply, {:error, "peer requires non-empty id, host, and pubkey"}, state}
  end

  def handle_call(:sdp_status, _from, state) do
    {:reply,
     %{
       enabled: true,
       perimeter: "cloudflare-tunnel+hcg-dsl-v1",
       backside_bind: state.bind_ip,
       stealth_internal_routes: true,
       aibdp_version: "0.2"
     }, state}
  end

  def handle_call(:coprocessor_status, _from, state) do
    {:reply, %{active: state.coprocessor, available: @valid_coprocessors}, state}
  end

  def handle_call({:select_coprocessor, backend}, _from, state) when backend in @valid_coprocessors do
    {:reply, {:ok, %{active: backend}}, %{state | coprocessor: backend}}
  end

  def handle_call({:select_coprocessor, backend}, _from, state) do
    {:reply, {:error, "unsupported coprocessor '#{backend}'; expected one of #{Enum.join(@valid_coprocessors, ", ")}"}, state}
  end

  def handle_call(:sla_status, _from, state) do
    error_rate =
      if state.sla.total == 0, do: 0.0, else: Float.round(state.sla.errors / state.sla.total, 4)

    {:reply,
     %{
       started_at: state.started_at,
       total_invocations: state.sla.total,
       error_count: state.sla.errors,
       error_rate: error_rate,
       max_latency_ms: state.sla.max_latency_ms,
       cartridges_observed: map_size(state.sla.by_cartridge)
     }, state}
  end

  def handle_call(:community_submissions, _from, state) do
    {:reply, %{submissions: Enum.reverse(state.submissions), count: length(state.submissions)}, state}
  end

  def handle_call({:submit_community, %{"name" => name, "repository" => repo} = params}, _from, state)
      when is_binary(name) and name != "" and is_binary(repo) and repo != "" do
    submission = %{
      id: "sub-#{length(state.submissions) + 1}",
      name: name,
      repository: repo,
      spdx: Map.get(params, "spdx", "MPL-2.0"),
      tier: "Ayo",
      quarantine_status: "pending_review",
      submitted_at: DateTime.utc_now() |> DateTime.to_iso8601()
    }

    {:reply, {:ok, submission}, %{state | submissions: [submission | state.submissions]}}
  end

  def handle_call({:submit_community, _invalid}, _from, state) do
    {:reply, {:error, "submission requires non-empty name and repository"}, state}
  end

  def handle_call({:submit_order, %{"cartridge" => cart} = params}, _from, state)
      when is_binary(cart) and cart != "" do
    order = %{
      order_id: "ord-#{length(state.orders) + 1}",
      cartridge: cart,
      protocols: Map.get(params, "protocols", ["MCP"]),
      status: "accepted",
      created_at: DateTime.utc_now() |> DateTime.to_iso8601()
    }

    {:reply, {:ok, order}, %{state | orders: [order | state.orders]}}
  end

  def handle_call({:submit_order, _invalid}, _from, state) do
    {:reply, {:error, "order requires non-empty cartridge name"}, state}
  end

  def handle_call({:submit_order_ticket, %{"items" => items} = params}, _from, state)
      when is_list(items) and length(items) > 0 do
    ticket = %{
      ticket_id: "tkt-#{length(state.tickets) + 1}",
      items: items,
      priority: Map.get(params, "priority", "normal"),
      status: "queued",
      created_at: DateTime.utc_now() |> DateTime.to_iso8601()
    }

    {:reply, {:ok, ticket}, %{state | tickets: [ticket | state.tickets]}}
  end

  def handle_call({:submit_order_ticket, _invalid}, _from, state) do
    {:reply, {:error, "order-ticket requires non-empty items list"}, state}
  end

  @impl true
  def handle_cast({:record_invocation, cartridge, ok?, latency_ms}, state) do
    sla = state.sla
    prev = Map.get(sla.by_cartridge, cartridge, %{count: 0, errors: 0})
    updated_cart = %{count: prev.count + 1, errors: prev.errors + if(ok?, do: 0, else: 1)}

    new_sla = %{
      total: sla.total + 1,
      errors: sla.errors + if(ok?, do: 0, else: 1),
      max_latency_ms: max(sla.max_latency_ms, latency_ms),
      by_cartridge: Map.put(sla.by_cartridge, cartridge, updated_cart)
    }

    {:noreply, %{state | sla: new_sla}}
  end
end
