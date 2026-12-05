/**
 * RFC 8785 JSON Canonicalization Scheme (JCS)
 * Produces deterministic UTF-8 JSON bytes for cryptographic signing/verification.
 */

function serializeValue(value) {
    if (value === null) {
        return 'null';
    }
    const type = typeof value;
    if (type === 'boolean') {
        return value ? 'true' : 'false';
    }
    if (type === 'number') {
        if (!Number.isFinite(value)) {
            throw new Error('RFC 8785 forbids non-finite numbers');
        }
        return Object.is(value, -0) ? '0' : JSON.stringify(value);
    }
    if (type === 'string') {
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        const items = value.map((item) => (item === undefined ? 'null' : serializeValue(item)));
        return `[${items.join(',')}]`;
    }
    if (type === 'object') {
        // RFC 8785 Section 3.2.3: sort properties by UTF-16 code unit order
        const keys = Object.keys(value)
            .filter((k) => value[k] !== undefined)
            .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        const entries = keys.map((k) => `${JSON.stringify(k)}:${serializeValue(value[k])}`);
        return `{${entries.join(',')}}`;
    }
    throw new Error(`Unsupported JSON value type: ${type}`);
}

function canonicalizeJson(value) {
    if (value === undefined) {
        throw new Error('Top-level value cannot be undefined');
    }
    return serializeValue(value);
}

function canonicalizeJsonBytes(value) {
    return Buffer.from(canonicalizeJson(value), 'utf8');
}

module.exports = {
    canonicalizeJson,
    canonicalizeJsonBytes,
};
