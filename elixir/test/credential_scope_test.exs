# SPDX-License-Identifier: MPL-2.0
# Copyright (c) Jonathan D.A. Jewell <j.d.a.jewell@open.ac.uk>
defmodule BojRest.CredentialScopeTest do
  use ExUnit.Case, async: true
  alias BojRest.CredentialDecryptor, as: C

  @keyed %{"auth" => %{"method" => "api-key", "env_var" => "X_TOKEN"}}
  @keyless %{"auth" => %{"method" => "none", "env_var" => nil}}

  defp body(creds), do: %{"credentials" => creds}

  test "the credential the manifest names is passed on" do
    assert {:ok, %{"X_TOKEN" => "a"}} = C.extract_for(@keyed, body(%{"X_TOKEN" => "a"}), true)
  end

  test "no other variable is, alone or beside it" do
    for creds <- [%{"OTHER_SETTING" => "x"}, %{"PATH" => "x"}, %{"x_token" => "a"}, %{"X_TOKEN" => "a", "HOME" => "x"}] do
      assert {:error, _} = C.extract_for(@keyed, body(creds), true)
    end
  end

  test "a cartridge that names none gets none, and calls without any still work" do
    for cart <- [@keyless, %{}] do
      assert {:error, _} = C.extract_for(cart, body(%{"ANY_SETTING" => "x"}), true)
      assert {:error, _} = C.extract_for(cart, body(%{"" => "x"}), true)
      assert {:ok, %{}} = C.extract_for(cart, %{}, true)
    end
  end
end
