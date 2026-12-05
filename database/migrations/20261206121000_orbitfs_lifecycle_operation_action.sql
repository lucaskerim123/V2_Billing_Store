-- Extend the shared ledger without deleting history or changing active-operation uniqueness.
alter table public.orbitfs_deployment_operations drop constraint if exists orbitfs_deployment_operations_action_check;
alter table public.orbitfs_deployment_operations add constraint orbitfs_deployment_operations_action_check
check (action in ('deploy','base_update','redeploy','rollback','update','update_rollback','initialize','lifecycle'));
