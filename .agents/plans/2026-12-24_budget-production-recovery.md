---
title: Budget production recovery
date: 2026-12-24
description: Restore Kubernetes reconciliation and confirm the single PostgreSQL writer before resuming Budget traffic and verifying Jev.
tags: [budget, production, incident, kubernetes, postgresql]
---

# Budget production recovery

**Hold new writes until the PostgreSQL writer and Budget’s route agree.** I made no changes to shared systems during this investigation. The actions below are proposed.

## Incident evidence

On December 24, Budget lost database connections at 19:51 UTC, before the 20:02 push. At 20:55 all three PostgreSQL pods were unready. The previous `pg-3` container logged a lease renewal timeout at 20:59:21, reacquisition at 20:59:38 and a forced PostgreSQL stop at **21:00:04** as its [primary lease](https://cloudnative-pg.io/docs/1.31/failover/) approached expiry. A fresh signed-in Dev Chrome visit to Categorize at 21:01 returned 200 on authentication and 500 on two budget-list requests. “Try again” returned 500 at 21:02.

At 21:06 UTC, after its 121st restart, `pg-3` reported acquiring the primary lease. Budget reads resumed. Categorize, Transfers and All Accounts loaded, and the old Ask Jev confirmation opened and was canceled. At 21:10–11, read-only SQL confirmed `pg-3` was out of recovery on timeline 79. It had three Budget database connections and **zero streaming replicas**. `pg-1` had no PostgreSQL socket. `pg-2` reported fencing and did not respond to a readiness probe. The primary continued to log lease renewal failures and retries.

**The 15-minute stability check failed.** At 21:17:34 UTC, the primary recorded another lease renewal timeout. The operator requested shutdown at 21:17:54 and forced the stop at 21:17:55. Four seconds later Dev Chrome logged HTTP 500 on `/budget-revision`. The separate signed-in budget-list check returned 500 at 21:18:40 and again on confirmation. The public health response continued to report success. The renewed failure occurred while the API, web and worker were still on the old release.

Both the `pg-rw` EndpointSlice and legacy Endpoints advertised only `pg-1` as ready, last updated at 16:05 UTC. The active connections on `pg-3` show that these records alone cannot tell us the path every client uses. Verify new connections from the Budget network before declaring recovery. The operator reported divergent replicas. I could not verify a successful backup.

Longhorn’s last reports showed `pg-1` degraded (19:41 UTC), `pg-2` healthy (20:49) and `pg-3` healthy (21:00). All three volumes were attached. None reported a last backup time. These reports may be stale. At 21:05 UTC I matched each volume ID to the host filesystem. Talos reported 23.26 GB available on `pg-1`, 23.35 GB on `pg-2` and 23.27 GB on `pg-3`. All three filesystems were under 8% used. Check storage redundancy and host capacity before starting repairs.

Budget still served `9cc8d57`. Argo CD applied `10d10dd` to request image `5f6c68a`. Kubernetes had not observed the new API, worker or web generations. At 21:14 UTC, a read-only query to `budget_app.public.schema_migrations` returned `0009` as the last version and zero entries for `0010` through `0013`. A Budget rollback would leave the database and controller problems unresolved.

## Recovery order

1. **Protect data.** Preserve all three PostgreSQL volumes and their write-ahead logs. Check Longhorn health and free space, verify recoverable backups, and secure an [etcd snapshot](https://docs.siderolabs.com/talos/v1.14/build-and-extend-talos/cluster-operations-and-maintenance/etcd-maintenance) before disruptive control-plane work. Keep `pg-2` [fenced](https://cloudnative-pg.io/docs/1.31/fencing/) until its history and the authoritative timeline are verified. Avoid forced promotion, volume recreation, manual log deletion and endpoint edits. Do not restart healthy Budget processes to force new connections while the writer route is inconsistent.

2. **Recover the control plane.** On `macintel01`, inspect the UTM host’s CPU, thermal throttling and storage latency. The eight-vCPU guest had 1.2% idle CPU and [CPU pressure](https://docs.kernel.org/accounting/psi.html) near 93%. Its clock source was correct. Pause unrelated host work first. If pressure persists, identify high-cost, nonessential workloads and reduce them through GitOps as the API recovers. Preserve the single etcd member, networking, storage and database controllers. Keep the database’s isolation checks enabled. Proceed when [API readiness](https://kubernetes.io/docs/reference/using-api/health-checks/) repeatedly returns 200, the controller and scheduler renew their leases, and deployment generations advance. Watch the queued rollout as soon as reconciliation resumes. Both `api/src/index.ts` and `api/src/worker.ts` call `runMigrations()` on startup. The advisory lock in `api/src/core/migrate.ts` serializes runners. Each migration commits separately, so check the last recorded filename again after any interruption.

3. **Verify one writer.** Compare each reachable instance’s [recovery state](https://www.postgresql.org/docs/16/functions-admin.html), timeline and log position with the [CloudNativePG lease](https://cloudnative-pg.io/docs/1.31/failover/). Let the operator reconcile. Confirm the [EndpointSlice](https://kubernetes.io/docs/concepts/services-networking/endpoint-slices/) for `pg-rw` routes only to the verified, ready primary. Stop if roles conflict or a possible writer remains unaccounted for. If needed, rebuild one replica at a time from a verified source and confirm streaming before continuing. The operator reported `ReplicasDiverged` since December 21. Do not unconditionally rejoin either replica.

4. **Verify Budget.** After rollout, verify `0010`–`0013` in `schema_migrations`, Temporal connectivity, the running API, worker and web images, and fresh signed-in reads on Plan, Accounts, Transfers and Categorize. Verify all 119 prior proposals survived. When writes can safely resume, request one category suggestion and one consolidation suggestion without applying either. Compare assignments and defaults before and after. Observe at least 15 minutes without connection resets, lease gaps or new restarts.

## Implementation references

Use `home-systems` at `999a5fb2` for the node definition in `nostos/config.yaml`, machine settings in `nostos/templates/macintel01.yaml` and GitOps definitions in `k8s/applications/{postgres,budget}.yaml`. Follow up with verified backups, workload limits and an authenticated availability check. Budget’s `api/src/app.ts` returns a static success on `/health` even when PostgreSQL is down.
