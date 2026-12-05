const crypto = require('crypto');

const ANDROID_ATTESTATION_OID = '1.3.6.1.4.1.11129.2.1.17';

const SECURITY_LEVEL = {
    0: 'SOFTWARE',
    1: 'TEE',
    2: 'STRONGBOX',
};

const VERIFIED_BOOT_STATE = {
    0: 'VERIFIED',
    1: 'SELF_SIGNED',
    2: 'UNVERIFIED',
    3: 'FAILED',
};

/**
 * Official Google Android Hardware Attestation Root CA certificates
 * Source: https://developer.android.com/privacy-and-security/security-key-attestation
 */
const GOOGLE_ATTESTATION_ROOT_PEMS = [
    // Google Hardware Attestation Root CA (2022-2042, RSA-4096)
    `-----BEGIN CERTIFICATE-----
MIIFHDCCAwSgAwIBAgIJAPHBcqaZ6vUdMA0GCSqGSIb3DQEBCwUAMBsxGTAXBgNV
BAUTEGY5MjAwOWU4NTNiNmIwNDUwHhcNMjIwMzIwMTgwNzQ4WhcNNDIwMzE1MTgw
NzQ4WjAbMRkwFwYDVQQFExBmOTIwMDllODUzYjZiMDQ1MIICIjANBgkqhkiG9w0B
AQEFAAOCAg8AMIICCgKCAgEAr7bHgiuxpwHsK7Qui8xUFmOr75gvMsd/dTEDDJdS
Sxtf6An7xyqpRR90PL2abxM1dEqlXnf2tqw1Ne4Xwl5jlRfdnJLmN0pTy/4lj4/7
tv0Sk3iiKkypnEUtR6WfMgH0QZfKHM1+di+y9TFRtv6y//0rb+T+W8a9nsNL/ggj
nar86461qO0rOs2cXjp3kOG1FEJ5MVmFmBGtnrKpa73XpXyTqRxB/M0n1n/W9nGq
C4FSYa04T6N5RIZGBN2z2MT5IKGbFlbC8UrW0DxW7AYImQQcHtGl/m00QLVWutHQ
oVJYnFPlXTcHYvASLu+RhhsbDmxMgJJ0mcDpvsC4PjvB+TxywElgS70vE0XmLD+O
JtvsBslHZvPBKCOdT0MS+tgSOIfga+z1Z1g7+DVagf7quvmag8jfPioyKvxnK/Eg
sTUVi2ghzq8wm27ud/mIM7AY2qEORR8Go3TVB4HzWQgpZrt3i5MIlCaY504LzSRi
igHCzAPlHws+W0rB5N+er5/2pJKnfBSDiCiFAVtCLOZ7gLiMm0jhO2B6tUXHI/+M
RPjy02i59lINMRRev56GKtcd9qO/0kUJWdZTdA2XoS82ixPvZtXQpUpuL12ab+9E
aDK8Z4RHJYYfCT3Q5vNAXaiWQ+8PTWm2QgBR/bkwSWc+NpUFgNPN9PvQi8WEg5Um
AGMCAwEAAaNjMGEwHQYDVR0OBBYEFDZh4QB8iAUJUYtEbEf/GkzJ6k8SMB8GA1Ud
IwQYMBaAFDZh4QB8iAUJUYtEbEf/GkzJ6k8SMA8GA1UdEwEB/wQFMAMBAf8wDgYD
VR0PAQH/BAQDAgIEMA0GCSqGSIb3DQEBCwUAA4ICAQB8cMqTllHc8U+qCrOlg3H7
174lmaCsbo/bJ0C17JEgMLb4kvrqsXZs01U3mB/qABg/1t5Pd5AORHARs1hhqGIC
W/nKMav574f9rZN4PC2ZlufGXb7sIdJpGiO9ctRhiLuYuly10JccUZGEHpHSYM2G
tkgYbZba6lsCPYAAP83cyDV+1aOkTf1RCp/lM0PKvmxYN10RYsK631jrleGdcdkx
oSK//mSQbgcWnmAEZrzHoF1/0gso1HZgIn0YLzVhLSA/iXCX4QT2h3J5z3znluKG
1nv8NQdxei2DIIhASWfu804CA96cQKTTlaae2fweqXjdN1/v2nqOhngNyz1361mF
mr4XmaKH/ItTwOe72NI9ZcwS1lVaCvsIkTDCEXdm9rCNPAY10iTunIHFXRh+7KPz
lHGewCq/8TOohBRn0/NNfh7uRslOSZ/xKbN9tMBtw37Z8d2vvnXq/YWdsm1+JLVw
n6yYD/yacNJBlwpddla8eaVMjsF6nBnIgQOf9zKSe06nSTqvgwUHosgOECZJZ1Eu
zbH4yswbt02tKtKEFhx+v+OTge/06V+jGsqTWLsfrOCNLuA8H++z+pUENmpqnnHo
vaI47gC+TNpkgYGkkBT6B/m/U01BuOBBTzhIlMEZq9qkDWuM2cA5kW5V3FJUcfHn
w1IdYIg2Wxg7yHcQZemFQg==
-----END CERTIFICATE-----`,
    // Google Key Attestation CA1 (2025-2035, EC P-384, RKP)
    `-----BEGIN CERTIFICATE-----
MIICIjCCAaigAwIBAgIRAISp0Cl7DrWK5/8OgN52BgUwCgYIKoZIzj0EAwMwUjEc
MBoGA1UEAwwTS2V5IEF0dGVzdGF0aW9uIENBMTEQMA4GA1UECwwHQW5kcm9pZDET
MBEGA1UECgwKR29vZ2xlIExMQzELMAkGA1UEBhMCVVMwHhcNMjUwNzE3MjIzMjE4
WhcNMzUwNzE1MjIzMjE4WjBSMRwwGgYDVQQDDBNLZXkgQXR0ZXN0YXRpb24gQ0Ex
MRAwDgYDVQQLDAdBbmRyb2lkMRMwEQYDVQQKDApHb29nbGUgTExDMQswCQYDVQQG
EwJVUzB2MBAGByqGSM49AgEGBSuBBAAiA2IABCPaI3FO3z5bBQo8cuiEas4HjqCt
G/mLFfRT0MsIssPBEEU5Cfbt6sH5yOAxqEi5QagpU1yX4HwnGb7OtBYpDTB57uH5
Eczm34A5FNijV3s0/f0UPl7zbJcTx6xwqMIRq6NCMEAwDwYDVR0TAQH/BAUwAwEB
/zAOBgNVHQ8BAf8EBAMCAQYwHQYDVR0OBBYEFFIyuyz7RkOb3NaBqQ5lZuA0QepA
MAoGCCqGSM49BAMDA2gAMGUCMETfjPO/HwqReR2CS7p0ZWoD/LHs6hDi422opifH
EUaYLxwGlT9SLdjkVpz0UUOR5wIxAIoGyxGKRHVTpqpGRFiJtQEOOTp/+s1GcxeY
uR2zh/80lQyu9vAFCj6E4AXc+osmRg==
-----END CERTIFICATE-----`,
    // Google Hardware Attestation Root CA (2019-2034, RSA-4096)
    `-----BEGIN CERTIFICATE-----
MIIFHDCCAwSgAwIBAgIJANUP8luj8tazMA0GCSqGSIb3DQEBCwUAMBsxGTAXBgNV
BAUTEGY5MjAwOWU4NTNiNmIwNDUwHhcNMTkxMTIyMjAzNzU4WhcNMzQxMTE4MjAz
NzU4WjAbMRkwFwYDVQQFExBmOTIwMDllODUzYjZiMDQ1MIICIjANBgkqhkiG9w0B
AQEFAAOCAg8AMIICCgKCAgEAr7bHgiuxpwHsK7Qui8xUFmOr75gvMsd/dTEDDJdS
Sxtf6An7xyqpRR90PL2abxM1dEqlXnf2tqw1Ne4Xwl5jlRfdnJLmN0pTy/4lj4/7
tv0Sk3iiKkypnEUtR6WfMgH0QZfKHM1+di+y9TFRtv6y//0rb+T+W8a9nsNL/ggj
nar86461qO0rOs2cXjp3kOG1FEJ5MVmFmBGtnrKpa73XpXyTqRxB/M0n1n/W9nGq
C4FSYa04T6N5RIZGBN2z2MT5IKGbFlbC8UrW0DxW7AYImQQcHtGl/m00QLVWutHQ
oVJYnFPlXTcHYvASLu+RhhsbDmxMgJJ0mcDpvsC4PjvB+TxywElgS70vE0XmLD+O
JtvsBslHZvPBKCOdT0MS+tgSOIfga+z1Z1g7+DVagf7quvmag8jfPioyKvxnK/Eg
sTUVi2ghzq8wm27ud/mIM7AY2qEORR8Go3TVB4HzWQgpZrt3i5MIlCaY504LzSRi
igHCzAPlHws+W0rB5N+er5/2pJKnfBSDiCiFAVtCLOZ7gLiMm0jhO2B6tUXHI/+M
RPjy02i59lINMRRev56GKtcd9qO/0kUJWdZTdA2XoS82ixPvZtXQpUpuL12ab+9E
aDK8Z4RHJYYfCT3Q5vNAXaiWQ+8PTWm2QgBR/bkwSWc+NpUFgNPN9PvQi8WEg5Um
AGMCAwEAAaNjMGEwHQYDVR0OBBYEFDZh4QB8iAUJUYtEbEf/GkzJ6k8SMB8GA1Ud
IwQYMBaAFDZh4QB8iAUJUYtEbEf/GkzJ6k8SMA8GA1UdEwEB/wQFMAMBAf8wDgYD
VR0PAQH/BAQDAgIEMA0GCSqGSIb3DQEBCwUAA4ICAQBOMaBc8oumXb2voc7XCWnu
XKhBBK3e2KMGz39t7lA3XXRe2ZLLAkLM5y3J7tURkf5a1SutfdOyXAmeE6SRo83U
h6WszodmMkxK5GM4JGrnt4pBisu5igXEydaW7qq2CdC6DOGjG+mEkN8/TA6p3cno
L/sPyz6evdjLlSeJ8rFBH6xWyIZCbrcpYEJzXaUOEaxxXxgYz5/cTiVKN2M1G2ok
QBUIYSY6bjEL4aUN5cfo7ogP3UvliEo3Eo0YgwuzR2v0KR6C1cZqZJSTnghIC/vA
D32KdNQ+c3N+vl2OTsUVMC1GiWkngNx1OO1+kXW+YTnnTUOtOIswUP/Vqd5SYgAI
mMAfY8U9/iIgkQj6T2W6FsScy94IN9fFhE1UtzmLoBIuUFsVXJMTz+Jucth+IqoW
Fua9v1R93/k98p41pjtFX+H8DslVgfP097vju4KDlqN64xV1grw3ZLl4CiOe/A91
oeLm2UHOq6wn3esB4r2EIQKb6jTVGu5sYCcdWpXr0AUVqcABPdgL+H7qJguBw09o
jm6xNIrw2OocrDKsudk/okr/AwqEyPKw9WnMlQgLIKw1rODG2NvU9oR3GVGdMkUB
ZutL8VuFkERQGt6vQ2OCw0sV47VMkuYbacK/xyZFiRcrPJPb41zgbQj9XAEyLKCH
ex0SdDrx+tWUDqG8At2JHA==
-----END CERTIFICATE-----`,
    // Google Hardware Attestation Root CA (2021-2036, RSA-4096)
    `-----BEGIN CERTIFICATE-----
MIIFHDCCAwSgAwIBAgIJAMNrfES5rhgxMA0GCSqGSIb3DQEBCwUAMBsxGTAXBgNV
BAUTEGY5MjAwOWU4NTNiNmIwNDUwHhcNMjExMTE3MjMxMDQyWhcNMzYxMTEzMjMx
MDQyWjAbMRkwFwYDVQQFExBmOTIwMDllODUzYjZiMDQ1MIICIjANBgkqhkiG9w0B
AQEFAAOCAg8AMIICCgKCAgEAr7bHgiuxpwHsK7Qui8xUFmOr75gvMsd/dTEDDJdS
Sxtf6An7xyqpRR90PL2abxM1dEqlXnf2tqw1Ne4Xwl5jlRfdnJLmN0pTy/4lj4/7
tv0Sk3iiKkypnEUtR6WfMgH0QZfKHM1+di+y9TFRtv6y//0rb+T+W8a9nsNL/ggj
nar86461qO0rOs2cXjp3kOG1FEJ5MVmFmBGtnrKpa73XpXyTqRxB/M0n1n/W9nGq
C4FSYa04T6N5RIZGBN2z2MT5IKGbFlbC8UrW0DxW7AYImQQcHtGl/m00QLVWutHQ
oVJYnFPlXTcHYvASLu+RhhsbDmxMgJJ0mcDpvsC4PjvB+TxywElgS70vE0XmLD+O
JtvsBslHZvPBKCOdT0MS+tgSOIfga+z1Z1g7+DVagf7quvmag8jfPioyKvxnK/Eg
sTUVi2ghzq8wm27ud/mIM7AY2qEORR8Go3TVB4HzWQgpZrt3i5MIlCaY504LzSRi
igHCzAPlHws+W0rB5N+er5/2pJKnfBSDiCiFAVtCLOZ7gLiMm0jhO2B6tUXHI/+M
RPjy02i59lINMRRev56GKtcd9qO/0kUJWdZTdA2XoS82ixPvZtXQpUpuL12ab+9E
aDK8Z4RHJYYfCT3Q5vNAXaiWQ+8PTWm2QgBR/bkwSWc+NpUFgNPN9PvQi8WEg5Um
AGMCAwEAAaNjMGEwHQYDVR0OBBYEFDZh4QB8iAUJUYtEbEf/GkzJ6k8SMB8GA1Ud
IwQYMBaAFDZh4QB8iAUJUYtEbEf/GkzJ6k8SMA8GA1UdEwEB/wQFMAMBAf8wDgYD
VR0PAQH/BAQDAgIEMA0GCSqGSIb3DQEBCwUAA4ICAQBTNNZe5cuf8oiq+jV0itTG
zWVhSTjOBEk2FQvh11J3o3lna0o7rd8RFHnN00q4hi6TapFhh4qaw/iG6Xg+xOan
63niLWIC5GOPFgPeYXM9+nBb3zZzC8ABypYuCusWCmt6Tn3+Pjbz3MTVhRGXuT/T
QH4KGFY4PhvzAyXwdjTOCXID+aHud4RLcSySr0Fq/L+R8TWalvM1wJJPhyRjqRCJ
erGtfBagiALzvhnmY7U1qFcS0NCnKjoO7oFedKdWlZz0YAfu3aGCJd4KHT0MsGiL
Zez9WP81xYSrKMNEsDK+zK5fVzw6jA7cxmpXcARTnmAuGUeI7VVDhDzKeVOctf3a
0qQLwC+d0+xrETZ4r2fRGNw2YEs2W8Qj6oDcfPvq9JySe7pJ6wcHnl5EZ0lwc4xH
7Y4Dx9RA1JlfooLMw3tOdJZH0enxPXaydfAD3YifeZpFaUzicHeLzVJLt9dvGB0b
HQLE4+EqKFgOZv2EoP686DQqbVS1u+9k0p2xbMA105TBIk7npraa8VM0fnrRKi7w
lZKwdH+aNAyhbXRW9xsnODJ+g8eF452zvbiKKngEKirK5LGieoXBX7tZ9D1GNBH2
Ob3bKOwwIWdEFle/YF/h6zWgdeoaNGDqVBrLr2+0DtWoiB1aDEjLWl9FmyIUyUm7
mD/vFDkzF+wm7cyWpQpCVQ==
-----END CERTIFICATE-----`,
];

// ---- Minimal strict ASN.1 DER reader (supports high-tag-number form >= 31) ----
function readDerElement(buf, offset = 0) {
    if (offset >= buf.length) {
        throw new Error('ASN.1 DER unexpected end of input');
    }
    const firstByte = buf[offset];
    const tagClass = (firstByte >> 6) & 0x03; // 0=universal, 1=application, 2=context, 3=private
    const constructed = (firstByte & 0x20) !== 0;
    let tagNumber = firstByte & 0x1f;
    let cursor = offset + 1;

    if (tagNumber === 0x1f) {
        tagNumber = 0;
        let safety = 0;
        while (true) {
            if (cursor >= buf.length) throw new Error('ASN.1 DER truncated high tag');
            const b = buf[cursor++];
            tagNumber = (tagNumber << 7) | (b & 0x7f);
            if ((b & 0x80) === 0) break;
            if (++safety > 5) throw new Error('ASN.1 DER tag too large');
        }
    }

    if (cursor >= buf.length) throw new Error('ASN.1 DER missing length');
    const lenByte = buf[cursor++];
    let length;
    if ((lenByte & 0x80) === 0) {
        length = lenByte;
    } else {
        const numOctets = lenByte & 0x7f;
        if (numOctets === 0 || numOctets > 4 || cursor + numOctets > buf.length) {
            throw new Error('ASN.1 DER invalid length encoding');
        }
        length = 0;
        for (let i = 0; i < numOctets; i++) {
            length = (length << 8) | buf[cursor++];
        }
    }

    const end = cursor + length;
    if (end > buf.length) {
        throw new Error('ASN.1 DER length exceeds buffer');
    }

    return {
        tagClass,
        constructed,
        tagNumber,
        headerStart: offset,
        valueStart: cursor,
        valueEnd: end,
        nextOffset: end,
        value: buf.subarray(cursor, end),
    };
}

function readDerChildren(buf) {
    const children = [];
    let offset = 0;
    while (offset < buf.length) {
        const el = readDerElement(buf, offset);
        children.push(el);
        offset = el.nextOffset;
    }
    return children;
}

function decodeOid(bytes) {
    if (bytes.length === 0) throw new Error('Empty OID');
    const first = bytes[0];
    const parts = [Math.floor(first / 40), first % 40];
    let val = 0;
    for (let i = 1; i < bytes.length; i++) {
        val = (val << 7) | (bytes[i] & 0x7f);
        if ((bytes[i] & 0x80) === 0) {
            parts.push(val);
            val = 0;
        }
    }
    return parts.join('.');
}

function decodeDerInt(bytes) {
    if (bytes.length === 0) throw new Error('Empty INTEGER');
    let result = 0;
    for (let i = 0; i < bytes.length; i++) {
        result = result * 256 + bytes[i];
    }
    if ((bytes[0] & 0x80) !== 0) {
        result -= Math.pow(256, bytes.length);
    }
    return result;
}

function decodeDerBool(bytes) {
    if (bytes.length !== 1) throw new Error('Invalid BOOLEAN length');
    return bytes[0] !== 0;
}

function extractExtensionValue(x509Cert, targetOid) {
    const certSeq = readDerElement(x509Cert.raw, 0);
    const certChildren = readDerChildren(certSeq.value);
    const tbsCert = certChildren[0];
    const tbsFields = readDerChildren(tbsCert.value);

    for (const field of tbsFields) {
        // TBSCertificate extensions are tagged [3] EXPLICIT SEQUENCE OF Extension
        if (field.tagClass === 2 && field.tagNumber === 3 && field.constructed) {
            const extSeq = readDerElement(field.value, 0);
            const extensions = readDerChildren(extSeq.value);
            for (const ext of extensions) {
                const extParts = readDerChildren(ext.value);
                if (extParts.length < 2) continue;
                const oid = decodeOid(extParts[0].value);
                if (oid === targetOid) {
                    const octetPart = extParts[extParts.length - 1];
                    return octetPart.value;
                }
            }
        }
    }
    return null;
}

function parseAuthorizationList(seqBytes) {
    const fields = readDerChildren(seqBytes);
    const parsed = {
        purposes: [],
        algorithm: null,
        keySize: null,
        digests: [],
        ecCurve: null,
        rootOfTrust: null,
    };

    for (const f of fields) {
        if (f.tagClass !== 2) continue;
        // Each item in AuthorizationList is context-specific EXPLICIT [tag]
        const inner = readDerElement(f.value, 0);
        switch (f.tagNumber) {
            case 1: // purpose SET OF INTEGER
                parsed.purposes = readDerChildren(inner.value).map((c) => decodeDerInt(c.value));
                break;
            case 2: // algorithm INTEGER
                parsed.algorithm = decodeDerInt(inner.value);
                break;
            case 3: // keySize INTEGER
                parsed.keySize = decodeDerInt(inner.value);
                break;
            case 5: // digest SET OF INTEGER
                parsed.digests = readDerChildren(inner.value).map((c) => decodeDerInt(c.value));
                break;
            case 10: // ecCurve INTEGER
                parsed.ecCurve = decodeDerInt(inner.value);
                break;
            case 704: { // rootOfTrust SEQUENCE
                const rotFields = readDerChildren(inner.value);
                if (rotFields.length < 3) {
                    throw new Error('Malformed rootOfTrust sequence');
                }
                const verifiedBootKey = rotFields[0].value;
                const deviceLocked = decodeDerBool(rotFields[1].value);
                const bootStateCode = decodeDerInt(rotFields[2].value);
                parsed.rootOfTrust = {
                    verifiedBootKeyHex: Buffer.from(verifiedBootKey).toString('hex'),
                    deviceLocked,
                    verifiedBootStateCode: bootStateCode,
                    verifiedBootState: VERIFIED_BOOT_STATE[bootStateCode] || 'UNKNOWN',
                };
                break;
            }
            default:
                break;
        }
    }
    return parsed;
}

function parseKeyDescription(extBytes) {
    const rootSeq = readDerElement(extBytes, 0);
    const fields = readDerChildren(rootSeq.value);
    if (fields.length < 8) {
        throw new Error(`Invalid KeyDescription length: ${fields.length}`);
    }

    const attestationVersion = decodeDerInt(fields[0].value);
    const attestationSecurityLevelCode = decodeDerInt(fields[1].value);
    const keymasterVersion = decodeDerInt(fields[2].value);
    const keymasterSecurityLevelCode = decodeDerInt(fields[3].value);
    const attestationChallenge = Buffer.from(fields[4].value);
    const uniqueId = Buffer.from(fields[5].value);
    const softwareEnforced = parseAuthorizationList(fields[6].value);
    const teeEnforced = parseAuthorizationList(fields[7].value);

    return {
        attestationVersion,
        attestationSecurityLevelCode,
        attestationSecurityLevel: SECURITY_LEVEL[attestationSecurityLevelCode] || 'UNKNOWN',
        keymasterVersion,
        keymasterSecurityLevelCode,
        keymasterSecurityLevel: SECURITY_LEVEL[keymasterSecurityLevelCode] || 'UNKNOWN',
        attestationChallenge,
        uniqueId,
        softwareEnforced,
        teeEnforced,
    };
}

function normalizeCertToX509(certInput) {
    if (certInput instanceof crypto.X509Certificate) return certInput;
    if (typeof certInput !== 'string' || certInput.trim().length === 0) {
        throw new Error('Certificate must be a non-empty PEM or base64 DER string');
    }
    const trimmed = certInput.trim();
    if (trimmed.includes('-----BEGIN CERTIFICATE-----')) {
        return new crypto.X509Certificate(trimmed);
    }
    const der = Buffer.from(trimmed, 'base64');
    return new crypto.X509Certificate(der);
}

function certSha256(x509Cert) {
    return crypto.createHash('sha256').update(x509Cert.raw).digest('hex');
}

function buildTrustedRootMap(extraRootPems = []) {
    const map = new Map();
    for (const pem of [...GOOGLE_ATTESTATION_ROOT_PEMS, ...extraRootPems]) {
        const cert = normalizeCertToX509(pem);
        map.set(certSha256(cert), cert);
    }
    return map;
}

/**
 * Verifies an Android Key Attestation certificate chain and derives
 * hardware trust and tier strictly on the server.
 */
function verifyAndroidAttestationChain({
    certificateChain,
    expectedChallenge,
    trustedRootPems = [],
    nowMs = Date.now(),
}) {
    if (!Array.isArray(certificateChain) || certificateChain.length < 2) {
        return { valid: false, reason: 'ATTESTATION_CHAIN_TOO_SHORT' };
    }

    let certs;
    try {
        certs = certificateChain.map(normalizeCertToX509);
    } catch (err) {
        return { valid: false, reason: `INVALID_CERTIFICATE_ENCODING: ${err.message}` };
    }

    const trustedRoots = buildTrustedRootMap(trustedRootPems);

    // 1. Validate validity window and cryptographic signature linkage from leaf -> root
    for (let i = 0; i < certs.length; i++) {
        const cert = certs[i];
        const validFrom = Date.parse(cert.validFrom);
        const validTo = Date.parse(cert.validTo);
        if (Number.isNaN(validFrom) || Number.isNaN(validTo) || nowMs < validFrom || nowMs > validTo) {
            return { valid: false, reason: `CERTIFICATE_EXPIRED_OR_NOT_YET_VALID_AT_INDEX_${i}` };
        }

        if (i < certs.length - 1) {
            const issuer = certs[i + 1];
            if (!cert.checkIssued(issuer)) {
                return { valid: false, reason: `CERTIFICATE_ISSUER_MISMATCH_AT_INDEX_${i}` };
            }
            if (!cert.verify(issuer.publicKey)) {
                return { valid: false, reason: `CERTIFICATE_SIGNATURE_INVALID_AT_INDEX_${i}` };
            }
        }
    }

    // 2. Verify top certificate chains to a pinned Root CA
    const topCert = certs[certs.length - 1];
    const topHash = certSha256(topCert);
    let anchoredToPinnedRoot = false;

    if (trustedRoots.has(topHash)) {
        if (!topCert.verify(topCert.publicKey)) {
            return { valid: false, reason: 'ROOT_SELF_SIGNATURE_INVALID' };
        }
        anchoredToPinnedRoot = true;
    } else {
        for (const rootCert of trustedRoots.values()) {
            if (topCert.checkIssued(rootCert) && topCert.verify(rootCert.publicKey)) {
                anchoredToPinnedRoot = true;
                break;
            }
        }
    }

    if (!anchoredToPinnedRoot) {
        return { valid: false, reason: 'UNTRUSTED_ATTESTATION_ROOT' };
    }

    // 3. Leaf public key must be EC P-256
    const leaf = certs[0];
    const pubKey = leaf.publicKey;
    if (pubKey.asymmetricKeyType !== 'ec' || pubKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
        return { valid: false, reason: 'LEAF_KEY_MUST_BE_EC_P256' };
    }

    // 4. Parse Android Key Attestation extension (1.3.6.1.4.1.11129.2.1.17)
    const extBytes = extractExtensionValue(leaf, ANDROID_ATTESTATION_OID);
    if (!extBytes) {
        return { valid: false, reason: 'MISSING_ANDROID_ATTESTATION_EXTENSION' };
    }

    let keyDesc;
    try {
        keyDesc = parseKeyDescription(extBytes);
    } catch (err) {
        return { valid: false, reason: `MALFORMED_ATTESTATION_EXTENSION: ${err.message}` };
    }

    // 5. Constant-time challenge verification
    const expectedBuf = Buffer.isBuffer(expectedChallenge)
        ? expectedChallenge
        : Buffer.from(String(expectedChallenge), 'utf8');
    if (
        keyDesc.attestationChallenge.length !== expectedBuf.length ||
        !crypto.timingSafeEqual(keyDesc.attestationChallenge, expectedBuf)
    ) {
        return { valid: false, reason: 'ATTESTATION_CHALLENGE_MISMATCH' };
    }

    // 6. Enforce hardware-backed security level (reject Software = 0)
    if (keyDesc.attestationSecurityLevelCode < 1 || keyDesc.keymasterSecurityLevelCode < 1) {
        return { valid: false, reason: 'SOFTWARE_ATTESTATION_REJECTED' };
    }

    // 7. Enforce Verified Boot & Locked Bootloader from teeEnforced.rootOfTrust
    const rot = keyDesc.teeEnforced.rootOfTrust;
    if (!rot) {
        return { valid: false, reason: 'MISSING_TEE_ROOT_OF_TRUST' };
    }
    if (!rot.deviceLocked) {
        return { valid: false, reason: 'UNLOCKED_BOOTLOADER_REJECTED' };
    }
    if (rot.verifiedBootState !== 'VERIFIED') {
        return { valid: false, reason: `UNVERIFIED_BOOT_STATE_${rot.verifiedBootState}` };
    }

    // 8. Derive server-side tier & trust strictly from verified hardware attestation
    const isStrongBox =
        keyDesc.attestationSecurityLevel === 'STRONGBOX' &&
        keyDesc.keymasterSecurityLevel === 'STRONGBOX';
    const securityLevel = isStrongBox ? 'STRONGBOX' : 'TEE';
    const hardwareTier = isStrongBox ? 'T1' : 'T2';
    const deviceTrust = isStrongBox ? 1.0 : 0.85;

    const ecPublicKeyPem = pubKey.export({ type: 'spki', format: 'pem' }).toString();
    const ecPublicKeySha256 = crypto
        .createHash('sha256')
        .update(pubKey.export({ type: 'spki', format: 'der' }))
        .digest('hex');

    return {
        valid: true,
        ecPublicKeyPem,
        ecPublicKeySha256,
        securityLevel,
        hardwareTier,
        deviceTrust,
        verifiedBootState: rot.verifiedBootState,
        deviceLocked: rot.deviceLocked,
        attestationVersion: keyDesc.attestationVersion,
        keymasterVersion: keyDesc.keymasterVersion,
    };
}

module.exports = {
    ANDROID_ATTESTATION_OID,
    GOOGLE_ATTESTATION_ROOT_PEMS,
    verifyAndroidAttestationChain,
    parseKeyDescription,
    extractExtensionValue,
};
