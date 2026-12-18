# MT5 Hosting Topology Spike — Decision Record

**Status:** provisional engineering decision for the first hosted demo only  
**Date:** 2026-12-18  
**Scope:** NoAds-operated Windows hosting for one synthetic/demo MT5 account  
**Spend:** none approved; this record does not authorize cloud provisioning or paid resources

## Decision

For the first hosted demo, use **one dedicated Windows VM for one demo broker account**, with one MT5 installation, one terminal process, one isolated data directory and one NoAds runtime identity. Keep the provider adapter abstract so the VM provider can be selected later.

Do not start with multiple customers' terminals on one shared Windows host. Do not use ordinary Windows process-isolated containers as the tenant security boundary. A pooled topology can be reconsidered only after a separate isolation review and measured capacity/cost tests. Hyper-V-isolated containers are a different isolation mode, but are not selected for the first spike.

This is a deliberately conservative validation topology, not a final unit-economics decision. It minimizes the number of isolation assumptions while we prove unattended login, EA startup, broker identity verification, heartbeat/snapshot ingestion, restart and safe deprovisioning.

## Evidence and implications

1. MetaQuotes documents that two terminal copies cannot run from the same directory; simultaneous copies require separate installation directories. Its installation guide also says multiple accounts simultaneously require the corresponding number of platform installations in different directories. This supports separate terminal installations as a minimum process-level boundary, not as a complete tenant-security boundary.
2. MetaQuotes documents that normal mode stores editable data under the Windows user's AppData directory and that data directories are associated with the installation path. Portable mode stores data in the installation directory, but when installed under Program Files it requires administrator rights and disabled UAC. The first spike should therefore use normal mode with a dedicated OS identity and explicit inspection of the actual data path, rather than relying on portable mode as a security control.
3. Microsoft documents that Windows process-isolated containers share the host kernel and that Windows containers should not be used to isolate untrusted code. Hyper-V isolation provides a stronger boundary, but adds a separate platform and operational validation requirement. For broker credentials and account-specific trading authority, a dedicated VM is the simpler first security boundary.
4. The terminal is a Windows desktop application and MT5's documented platform requirements target Windows 10/11. The first hosted runtime should therefore be a Windows VM, not a Linux container with an assumed compatibility layer.

References:
- MetaQuotes, [How to Start the Trading Platform](https://www.metatrader5.com/en/terminal/help/start_advanced/start)
- MetaQuotes, [Platform Installation](https://www.metatrader5.com/en/terminal/help/start_advanced/installation)
- Microsoft, [Windows containers overview](https://learn.microsoft.com/en-us/virtualization/windowscontainers/about/)
- Microsoft, [Windows container networking and isolation considerations](https://learn.microsoft.com/en-us/virtualization/windows-server/networking/sdn/technologies/containers/container-networking-overview)
- Microsoft, [Windows container isolation modes](https://learn.microsoft.com/en-us/virtualization/windowscontainers/manage-containers/hyperv-container)

## First-demo acceptance gates

No customer or live broker credentials. Use a synthetic test account and an explicitly approved demo broker account only after the infrastructure provider and spend are approved.

- [ ] Provision one Windows VM in a region selected after latency and provider review.
- [ ] Install one broker-supported MT5 terminal in a dedicated directory using the official installer.
- [ ] Run the terminal under a dedicated, least-privilege Windows identity; verify the actual terminal data directory and ACLs.
- [ ] Install the NoAds EA/bridge and bind it to exactly one internal runtime identity.
- [ ] Deliver broker credentials only through the runtime secret-injection path; never place them in task payloads, command-line arguments, logs, crash dumps or customer responses.
- [ ] Verify reported broker login and server match the connected account before allowing the runtime to become online.
- [ ] Verify heartbeat, snapshot freshness, reconnect and restart behaviour.
- [ ] Kill/restart the terminal and host agent; verify the runtime is fenced until reconciliation completes.
- [ ] Revoke the customer account; verify credentials are erased from the control-plane vault and runtime authority is stopped/revoked.
- [ ] Destroy the VM and verify retained audit evidence contains no broker password or terminal token.

The first spike is read-only. It must not submit, modify or cancel broker orders.

## Measurements to capture

Record actual values rather than estimates:
- VM SKU, vCPU, RAM, disk, Windows edition and region.
- Idle and peak CPU/RAM for one terminal plus EA.
- Terminal startup, broker login and first-snapshot latency.
- Reconnect and restart recovery time.
- Data-directory and process ACL verification results.
- Monthly VM, disk, egress, backup and monitoring cost at the chosen provider's quoted rate.
- Operational steps and failure modes for provisioning, update, restart and destroy.

## Reconsidering pooled hosting

A pooled-host experiment is a later, separately approved spike. It must prove:
- per-account OS identity, process isolation, terminal install/data-directory isolation and secret access controls;
- no cross-account filesystem, process, IPC, snapshot, log or command access;
- resource limits and noisy-neighbour behaviour under concurrent terminal load;
- host failure blast radius, drain/restart behaviour and account recovery;
- broker/vendor licensing and hosting terms;
- cost per active account including reserved headroom and operational overhead.

A lower VM count alone is not sufficient evidence to pool accounts. If the security boundary depends on process isolation alone, reject the design for hostile multi-tenant workloads.

## Explicit non-decisions

- No cloud vendor, region, VM SKU or monthly budget is selected.
- No VM has been provisioned and no paid resource is authorized.
- No production capacity, cost per customer or availability claim is made.
- No live trading or order execution is enabled.
