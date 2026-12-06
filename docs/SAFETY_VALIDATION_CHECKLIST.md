# Independent Safety Validation Checklist

## Required evidence

An independent structural engineer or accredited laboratory should review and sign off on:

- Sensor placement and calibration methodology
- Accelerometer, gyroscope, barometer, and microphone tolerances
- False-positive and false-negative test results
- Threshold selection and uncertainty handling
- Consensus logic and device-trust weighting
- Digital-twin correlations and model limitations
- Tamper detection and replay prevention
- Network, GPS, and timing failure modes
- Offline queue and duplicate-event behavior
- Escalation latency and operator acknowledgement
- Alert phrasing and prohibited automatic claims

## Test protocol

- Use known, safe laboratory vibration sources.
- Test low-end, mid-range, and premium Android hardware.
- Exercise missing and degraded sensor configurations.
- Test clock skew, replay, signature failure, and revoked devices.
- Inject gateway loss, database loss, and backup restoration.
- Verify critical alerts reach humans within the target response time.
- Conduct a red-team tampering and privacy review.
- Repeat tests with independent data and third-party tooling.

## Sign-off record

Record these fields for every release:

- Release version:
- Repository commit:
- Device build:
- Gateway build:
- Test date:
- Test location:
- Independent reviewer:
- Organization and accreditation:
- Scope:
- Results:
- Exceptions:
- Expiry date:
- Approval signature:

No public disaster alert should rely solely on automated output. Local authorities and trained operators must confirm emergency actions.
