let lastAlertAtMs = 0;

function isEscalationStatus(status) {
    return status === 'CRITICAL' || status === 'HIGH';
}

async function escalateRiskAlert(event) {
    const webhookUrl = process.env.ALERT_ESCALATION_WEBHOOK_URL?.trim();
    if (!webhookUrl) return { dispatched: false, reason: 'ALERT_ESCALATION_NOT_CONFIGURED' };

    const risk = Number(event.finalRiskScore);
    const minimumRisk = Number(process.env.ALERT_ESCALATION_MIN_RISK ?? 0.85);
    const cooldownMs = Number(process.env.ALERT_ESCALATION_COOLDOWN_MS ?? 300000);
    if (!isEscalationStatus(event.status) || !Number.isFinite(risk) || risk < minimumRisk) {
        return { dispatched: false, reason: 'BELOW_ESCALATION_THRESHOLD' };
    }

    const nowMs = Date.now();
    if (nowMs - lastAlertAtMs < cooldownMs) {
        return { dispatched: false, reason: 'COOLDOWN_ACTIVE' };
    }
    lastAlertAtMs = nowMs;

    const headers = {
        'content-type': 'application/json',
        'user-agent': 'Aegis-Sensor-Gateway/1.0',
    };
    if (process.env.ALERT_ESCALATION_BEARER_TOKEN) {
        headers.authorization = `Bearer ${process.env.ALERT_ESCALATION_BEARER_TOKEN}`;
    }

    const response = await fetch(webhookUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
            source: 'citizen-sensor-network',
            severity: event.status,
            occurredAt: event.receivedAt,
            event: {
                eventId: event.eventId,
                sensorRef: event.sensorRef,
                geohash: event.geohash,
                latitude: event.latitude,
                longitude: event.longitude,
                riskScore: risk,
                twinCorrelation: event.twinCorrelation,
                structureId: event.structureId,
            },
        }),
        signal: AbortSignal.timeout(5000),
    });

    if (!response.ok) {
        throw new Error(`Escalation webhook returned HTTP ${response.status}`);
    }
    return { dispatched: true, status: event.status, riskScore: risk };
}

module.exports = {
    escalateRiskAlert,
};
