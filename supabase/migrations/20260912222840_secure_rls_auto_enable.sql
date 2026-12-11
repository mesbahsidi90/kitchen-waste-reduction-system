-- Supabase creates this trigger function when automatic RLS is enabled.
-- Trigger execution does not require Data API roles to call it directly.
-- The function is absent on local and CI databases, so revoke only when it exists.
do $$
begin
  if to_regprocedure('public.rls_auto_enable()') is not null then
    revoke execute on function public.rls_auto_enable() from public, anon, authenticated;
  end if;
end
$$;
