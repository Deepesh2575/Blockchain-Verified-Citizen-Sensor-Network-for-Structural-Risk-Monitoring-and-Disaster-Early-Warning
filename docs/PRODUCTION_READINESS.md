# Production Readiness Operations

This document covers operational safeguards for a pilot deployment. It does not certify the system for emergency use.

## Load monitoring

The gateway exposes:

- `GET /api/health` for process and database readiness
- `GET /api/metrics` for authenticated request, error, latency, memory, and load metrics

Configure an external monitor or uptime service to call `/api/health` every 30 to 60 seconds. Configure alerting for:

- Health endpoint unavailable
- HTTP error rate above 5%
- Ingest failure rate above 1%
- Request latency above 2 seconds
- Memory growth or process restarts
- Disk or database backup failures

Prometheus or hosted monitoring can scrape `/api/metrics`, but the endpoint is JSON rather than Prometheus exposition format.

## Backup and restore

For a live SQLite gateway:

```powers
cd backend-gateway
npm run backup
```

This creates a consistent backup under `./backups` or `SQLITE_BACKUP_DIR`.

Recommended schedule:

- Backup every 6 hours
- Retain 7 daily backups
- Copy backups to object storage or another host
- Test restoration quarterly

Restore only with the gateway stopped:

```powers
npm run restore -- C:\backups\gateway-2026.sqlite --force
```

The restore script preserves the existing database as `*.pre-restore-*` before replacing it.

## Alert escalation

Set these gateway variables:

```env
ALERT_ESCALATION_WEBHOOK_URL=https://alerts.example.com/aegis
ALERT_ESCALATION_BEARER_TOKEN=<secret>
ALERT_ESCALATION_MIN_RISK=0.85
ALERT_ESCALATION_COOLDOWN_MS=300000
```

The gateway sends a signed HTTP POST to the webhook only for `HIGH` or `CRITICAL` events above the configured risk threshold. Delivery is best-effort and cooldown-limited. Production deployments must add durable delivery, acknowledgements, retries, a dead-letter queue, and an on-call escalation schedule.

Recommended escalation flow:

1. Gateway webhook receives event.
2. Alert platform acknowledges and enriches event.
3. Page the operator immediately for `CRITICAL`.
4. Create a time-bounded human action requirement.
5. Escalate to incident commander and local emergency authority if unacknowledged.
6. Record all acknowledgements and actions.

## Database and deployment safeguards

- Run the gateway with an HTTPS reverse proxy.
- Set `READ_API_TOKEN` and `PUBLIC_FEED_SALT` to separate high-entropy secrets.
- Persist `/app/data` on a backed-up volume.
- Pin container image and Node.js versions.
- Rate-limit public traffic at the load balancer.
- Keep `SIMULATION=false` in production.
- Do not expose exact sensor locations to public feeds.
- Rotate read tokens and revocation credentials on a defined schedule.

## Independent safety validation

The project is not an authoritative disaster-warning system until independent experts validate it. Deploy only in controlled pilots and keep human confirmation in the operational loop.
