-- Extend the existing installation-scoped operation ledger to cover the
-- standalone System Updater. Keep historical Base actions and the unique
-- active-operation index intact; no existing records are changed.
alter table public.orbitfs_deployment_operations
  drop constraint if exists orbitfs_deployment_operations_action_check;
alter table public.orbitfs_deployment_operations
  add constraint orbitfs_deployment_operations_action_check
  check (action in ('deploy','base_update','redeploy','rollback','update','update_rollback'));
comment on table public.orbitfs_deployment_operations is
  'Shared execution ledger for Base installation/recovery and System Updater operations; immutable installation release history remains separate.';
