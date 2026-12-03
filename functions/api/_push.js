// ... existing code ...
function b64uToBytes(base64Url) {
    const clean = String(base64Url || '').replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (clean.length % 4)) % 4;
    const padded = clean + '='.repeat(padLen);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

function bytesToB64u(bytes) {
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let binary = '';
    for (let i = 0; i < arr.length; i++) {
        binary += String.fromCharCode(arr[i]);
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function concatBytes(...arrays) {
    const totalLength = arrays.reduce((sum, a) => sum + a.length, 0);
    const out = new Uint8Array(totalLength);
    let offset = 0;
    for (const a of arrays) {
        out.set(a, offset);
        offset += a.length;
    }
    return out;
}

async function importVapidKeys(publicKeyB64u, privateKeyB64u) {
    const pubBytes = b64uToBytes(publicKeyB64u);
    const privBytes = b64uToBytes(privateKeyB64u);

    // Uncompressed P-256 public key is 65 bytes: 0x04 || X (32 bytes) || Y (32 bytes)
    if (pubBytes.length !== 65 || pubBytes[0] !== 0x04 || privBytes.length !== 32) {
        throw new Error('Invalid VAPID P-256 key length or format');
    }

    const jwk = {
        kty: 'EC',
        crv: 'P-256',
        x: bytesToB64u(pubBytes.slice(1, 33)),
        y: bytesToB64u(pubBytes.slice(33, 65)),
        d: bytesToB64u(privBytes),
        ext: true
    };

    const privateKey = await crypto.subtle.importKey(
        'jwk',
        jwk,
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['sign']
    );

    return { privateKey, pubBytes };
}

async function makeVapidJwt(audienceOrigin, subject, privateKey) {
    const header = { typ: 'JWT', alg: 'ES256' };
    const nowSec = Math.floor(Date.now() / 1000);
    const payload = {
        aud: audienceOrigin,
        exp: nowSec + 12 * 3600,
        sub: subject
    };

    const unsignedToken = `${bytesToB64u(new TextEncoder().encode(JSON.stringify(header)))}.${bytesToB64u(new TextEncoder().encode(JSON.stringify(payload)))}`;
    const sigBuffer = await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        privateKey,
        new TextEncoder().encode(unsignedToken)
    );

    return `${unsignedToken}.${bytesToB64u(new Uint8Array(sigBuffer))}`;
}

async function hkdf(salt, ikm, info, length) {
    const keyMaterial = await crypto.subtle.importKey(
        'raw',
        ikm,
        'HKDF',
        false,
        ['deriveBits']
    );
    const bits = await crypto.subtle.deriveBits(
        {
            name: 'HKDF',
            hash: 'SHA-256',
            salt: salt.length ? salt : new Uint8Array(32),
            info
        },
        keyMaterial,
        length * 8
    );
    return new Uint8Array(bits);
}

async function encryptPayload(plainText, p256dhB64u, authB64u) {
    const clientPubBytes = b64uToBytes(p256dhB64u);
    const authSecret = b64uToBytes(authB64u);

    const serverKeyPair = await crypto.subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' },
        true,
        ['deriveBits']
    );

    const clientKey = await crypto.subtle.importKey(
        'raw',
        clientPubBytes,
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        []
    );

    const sharedSecretBits = await crypto.subtle.deriveBits(
        { name: 'ECDH', public: clientKey },
        serverKeyPair.privateKey,
        256
    );
    const sharedSecret = new Uint8Array(sharedSecretBits);

    const serverPubRaw = new Uint8Array(
        await crypto.subtle.exportKey('raw', serverKeyPair.publicKey)
    );

    // RFC 8291 PRK derivation
    const authInfo = concatBytes(
        new TextEncoder().encode('WebPush: info\0'),
        clientPubBytes,
        serverPubRaw
    );
    const prk = await hkdf(authSecret, sharedSecret, authInfo, 32);

    // Content encryption key & 12-byte nonce
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const cek = await hkdf(salt, prk, new TextEncoder().encode('Content-Encoding: aes128gcm\0'), 16);
    const nonce = await hkdf(salt, prk, new TextEncoder().encode('Content-Encoding: nonce\0'), 12);

    // Pad plain text with delimiter 0x02
    const plainBytes = new TextEncoder().encode(plainText);
    const paddedPlaintext = concatBytes(plainBytes, new Uint8Array([2]));

    const aesKey = await crypto.subtle.importKey(
        'raw',
        cek,
        { name: 'AES-GCM' },
        false,
        ['encrypt']
    );

    const cipherBuffer = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce },
        aesKey,
        paddedPlaintext
    );
    const cipherBytes = new Uint8Array(cipherBuffer);

    // aes128gcm header: salt (16B) + rs (4B big-endian) + idlen (1B) + keyid (65B)
    const rs = new Uint8Array(4);
    new DataView(rs.buffer).setUint32(0, 4096, false);
    const idLen = new Uint8Array([serverPubRaw.length]);

    return concatBytes(salt, rs, idLen, serverPubRaw, cipherBytes);
}

export async function sendPush(env, subscription, payloadObj) {
    if (!subscription || !subscription.endpoint || !subscription.keys || !subscription.keys.p256dh || !subscription.keys.auth) {
        return { ok: false, error: 'Invalid subscription' };
    }
    if (!env || !env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) {
        return { ok: false, error: 'VAPID keys not configured' };
    }

    try {
        const { endpoint, keys } = subscription;
        const aud = new URL(endpoint).origin;
        const { privateKey, pubBytes } = await importVapidKeys(env.VAPID_PUBLIC_KEY, env.VAPID_PRIVATE_KEY);
        const jwt = await makeVapidJwt(aud, env.VAPID_SUBJECT || 'mailto:admin@rorraxy.com', privateKey);
        const body = await encryptPayload(JSON.stringify(payloadObj || {}), keys.p256dh, keys.auth);

        const res = await fetch(endpoint, {
            method: 'POST',
            headers: {
                'Authorization': `vapid t=${jwt}, k=${bytesToB64u(pubBytes)}`,
                'Content-Encoding': 'aes128gcm',
                'Content-Type': 'application/octet-stream',
                'TTL': '60',
                'Urgency': 'high'
            },
            body
        });

        await res.text().catch(() => '');
        return { ok: res.ok, status: res.status };
    } catch (e) {
        return { ok: false, error: e && e.message ? e.message : 'Push delivery failed' };
    }
}
