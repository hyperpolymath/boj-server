# SPDX-License-Identifier: MPL-2.0
# Copyright (c) Jonathan D.A. Jewell <j.d.a.jewell@open.ac.uk>
defmodule HttpCapabilityGateway.PolicyLoader do
  @moduledoc """
  Loads DSL v1 or v2 from one YAML mapping. The BoJ catalog emits v1.

  ## Static mode (YAML file)

      iex> yaml = \"\"\"
      ...> dsl_version: "1"
      ...> governance:
      ...>   global_verbs:
      ...>     - GET
      ...> \"\"\"
      iex> PolicyLoader.load_policy(yaml)
      {:ok, %{"dsl_version" => "1", "governance" => %{"global_verbs" => ["GET"]}}}

      iex> PolicyLoader.load_from_file("nonexistent.yaml")
      {:error, "File not found: nonexistent.yaml"}

  ## Catalog mode (BoJ Server auto-policy)

  `load_from_boj_catalog/1` reads every `<cartridges_root>/*/cartridge.json`
  at boot and infers per-cartridge invoke exposure from `auth.method`:

      "none"         → "public"
      anything else  → "authenticated"

  This eliminates all manual `gateway-policy.yaml` maintenance — adding or
  modifying a cartridge's `auth.method` automatically updates gateway policy
  on the next restart.

  See boj-server's `docs/gateway-catalog-integration.adoc` for the full design.
  """

  require Logger

  @spec load_policy(content :: String.t()) :: {:ok, map()} | {:error, String.t()}
  def load_policy(content) when is_binary(content) do
    trimmed = String.trim(content)

    cond do
      trimmed == "" ->
        {:error, "Empty policy"}

      true ->
        case YamlElixir.read_all_from_string(trimmed) do
          {:ok, [%{} = policy]} ->
            # Keep YAML sequences distinct from empty maps. A second
            # pair-preserving pass rejects duplicate keys before activation.
            with {:ok, [pairs]} <- YamlElixir.read_all_from_string(trimmed, maps_as_keywords: true) do
              if unique_keys?(pairs), do: {:ok, policy}, else: {:error, "Duplicate YAML key"}
            end

          {:ok, _} ->
            {:error, "Policy must be a map in a single YAML document"}

          {:error, reason} ->
            {:error, "YAML parsing error: #{inspect(reason)}"}
        end
    end
  end

  defp unique_keys?([{_, _} | _] = pairs) do
    keys = Enum.map(pairs, &elem(&1, 0))
    length(keys) == MapSet.size(MapSet.new(keys)) and
      Enum.all?(pairs, fn {_, value} -> unique_keys?(value) end)
  end

  defp unique_keys?(items) when is_list(items), do: Enum.all?(items, &unique_keys?/1)
  defp unique_keys?(_), do: true

  @doc """
  Loads policy from disk and parses the YAML content.
  """
  @spec load_from_file(path :: String.t()) :: {:ok, map()} | {:error, String.t()}
  def load_from_file(path) when is_binary(path) do
    Logger.info("Loading policy from file: #{path}")

    case File.read(path) do
      {:ok, content} ->
        load_policy(content)

      {:error, reason} ->
        {:error, "File not found: #{path} (#{inspect(reason)})"}
    end
  end

  @doc """
  Builds a DSL v1 policy map by reading every `cartridges_root/*/cartridge.json`
  from a BoJ Server cartridges directory.

  Inference table for `auth.method` → gateway exposure:
    "none"        → "public"
    anything else → "authenticated"

  The generated policy covers the full boj-server route surface:
    GET  /health, /menu, /cartridges, /cartridge/:name, /.well-known/boj-node-pubkey
    POST /cartridge/<name>/invoke  — one route per cartridge, exposure inferred

  Returns {:ok, policy_map} on success.  If the cartridges_root does not exist
  or contains no valid cartridge.json files, returns {:error, reason}.
  """
  @spec load_from_boj_catalog(cartridges_root :: String.t()) ::
          {:ok, map()} | {:error, String.t()}
  def load_from_boj_catalog(cartridges_root) when is_binary(cartridges_root) do
    Logger.info("Building gateway policy from BoJ catalog", root: cartridges_root)

    unless File.dir?(cartridges_root) do
      {:error, "BoJ cartridges_root does not exist: #{cartridges_root}"}
    else
      cartridges =
        cartridges_root
        |> File.ls!()
        |> Enum.flat_map(fn name ->
          path = Path.join([cartridges_root, name, "cartridge.json"])

          case File.read(path) do
            {:ok, content} ->
              case Jason.decode(content) do
                {:ok, map} when is_map(map) -> [map]
                _ ->
                  Logger.warning("Skipping malformed cartridge.json", path: path)
                  []
              end

            {:error, _} ->
              []
          end
        end)

      if cartridges == [] do
        {:error, "No valid cartridge.json files found in #{cartridges_root}"}
      else
        {:ok, build_policy(cartridges)}
      end
    end
  end

  # ── policy construction ────────────────────────────────────────────────────

  # Builds the DSL v1 policy map from a list of cartridge maps.
  defp build_policy(cartridges) do
    invoke_routes = Enum.flat_map(cartridges, &invoke_route/1)

    static_routes = [
      route("^/health$", ["GET"], "public"),
      route("^/menu$", ["GET"], "public"),
      route("^/cartridges$", ["GET"], "public"),
      route("^/cartridge/[^/]+$", ["GET"], "public"),
      route("^/.well-known/boj-node-pubkey$", ["GET"], "public")
    ]

    %{
      "dsl_version" => "1",
      "service" => %{"name" => "boj-server"},
      "governance" => %{
        "global_verbs" => ["GET"],
        "routes" => static_routes ++ invoke_routes
      },
      "stealth" => %{"enabled" => true, "status_code" => 404}
    }
  end

  defp invoke_route(cart) do
    name = Map.get(cart, "name")

    case name do
      nil ->
        []

      _ ->
        auth_method = get_in(cart, ["auth", "method"]) || "none"
        exposure = if auth_method == "none", do: "public", else: "authenticated"
        path = "^/cartridge/#{Regex.escape(name)}/invoke$"
        [route(path, ["POST"], exposure, %{"cartridge" => name})]
    end
  end

  defp route(path, verbs, exposure, extra \\ %{}) do
    Map.merge(%{"path" => path, "verbs" => verbs, "exposure" => exposure}, extra)
  end
end
