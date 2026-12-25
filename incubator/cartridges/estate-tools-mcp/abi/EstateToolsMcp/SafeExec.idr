-- SPDX-License-Identifier: MPL-2.0
-- Copyright (c) 2026 Jonathan D.A. Jewell (hyperpolymath) <j.d.a.jewell@open.ac.uk>
--
-- EstateToolsMcp.SafeExec: when may estate-tools-mcp start a program?
--
-- This proves the decision table below. It does not prove the Zig code: the
-- two are kept in step by hand, and the Zig test checks all 16 rows.

module EstateToolsMcp.SafeExec

%default total

public export
data Decision = Run | NotAllowed | NoRoot | OutsideRoot | Absent

||| The C value that estate_tools_decide returns.
public export
toInt : Decision -> Int
toInt Run         = 0
toInt NotAllowed  = 1
toInt NoRoot      = 2
toInt OutsideRoot = 3
toInt Absent      = 4

||| Arguments: tool listed, root set, paths inside the root, program found.
public export
decide : (allowed, hasRoot, inside, found : Bool) -> Decision
decide False _     _     _     = NotAllowed
decide True  False _     _     = NoRoot
decide True  True  False _     = OutsideRoot
decide True  True  True  False = Absent
decide True  True  True  True  = Run

||| Deny by default: an unlisted tool never runs, whatever else holds.
export
unlistedIsRefused : (r, i, f : Bool) -> decide False r i f = NotAllowed
unlistedIsRefused _ _ _ = Refl

||| If the answer is Run, then all four conditions held.
export
runNeedsAll : (a, r, i, f : Bool) -> decide a r i f = Run ->
              (a = True, r = True, i = True, f = True)
runNeedsAll True  True  True  True  Refl = (Refl, Refl, Refl, Refl)
runNeedsAll False _     _     _     Refl impossible
runNeedsAll True  False _     _     Refl impossible
runNeedsAll True  True  False _     Refl impossible
runNeedsAll True  True  True  False Refl impossible
