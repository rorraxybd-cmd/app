import { sendPush } from './push.js';

function cleanPhone(p) {
    return String(p || '').replace(/[\s\-\(\)\+]/g, '').trim();
}

function jsonResponse(data, corsHeaders, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            ...corsHeaders
        }
    });
}

async function ensureSchema(env) {
    try {
        await env.chat.prepare(`
            CREATE TABLE IF NOT EXISTS chat_master_system (
                id TEXT PRIMARY KEY,
                record_type TEXT NOT NULL,
                phone_number TEXT NOT NULL,
                recipient_phone TEXT,
                display_name TEXT,
                username TEXT,
                email TEXT,
                magic_code TEXT,
                ip_address TEXT,
                unique_id TEXT,
                is_verified INTEGER DEFAULT 0,
                is_online INTEGER DEFAULT 1,
                message_text TEXT,
                message_type TEXT DEFAULT 'text',
                message_status TEXT DEFAULT 'sent',
                media_url TEXT,
                avatar_url TEXT,
                file_size INTEGER DEFAULT 0,
                expires_at DATETIME,
                is_live INTEGER DEFAULT 0,
                contacts_json TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `).run();

        // পুরনো টেবিলে message_type কলাম না থাকলে স্বয়ংক্রিয়ভাবে যোগ করবে
        try {
            await env.chat.prepare(`ALTER TABLE chat_master_system ADD COLUMN message_type TEXT DEFAULT 'text'`).run();
        } catch (e) {
            // কলাম আগে থেকেই থাকলে ইগনোর করবে
        }
    } catch (err) {
        console.error('Schema check error:', err);
    }
}

function b64uToBytes(base64Url) {
    const clean = String(base64Url || '').replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (clean.length % 4)) % 4;
    const padded = clean + '='.repeat(padLen);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

function bytesToB64u(bytes) {
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let binary = '';
    for (let i = 0; i < arr.length; i++) binary += String.fromCharCode(arr[i]);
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

async function sendWebPushNotification(env, subscription, payloadObj) {
    if (!subscription || !subscription.endpoint || !subscription.keys?.p256dh || !subscription.keys?.auth) return;
    if (!env || !env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) return;

    try {
        const pubBytes = b64uToBytes(env.VAPID_PUBLIC_KEY);
        const privBytes = b64uToBytes(env.VAPID_PRIVATE_KEY);
        if (pubBytes.length !== 65 || pubBytes[0] !== 0x04 || privBytes.length !== 32) return;

        const privateKey = await crypto.subtle.importKey(
            'jwk',
            {
                kty: 'EC', crv: 'P-256',
                x: bytesToB64u(pubBytes.slice(1, 33)),
                y: bytesToB64u(pubBytes.slice(33, 65)),
                d: bytesToB64u(privBytes), ext: true
            },
            { name: 'ECDSA', namedCurve: 'P-256' },
            false,
            ['sign']
        );

        const aud = new URL(subscription.endpoint).origin;
        const header = bytesToB64u(new TextEncoder().encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
        const payload = bytesToB64u(new TextEncoder().encode(JSON.stringify({
            aud, exp: Math.floor(Date.now() / 1000) + 43200,
            sub: env.VAPID_SUBJECT || 'mailto:admin@rorraxy.com'
        })));
        const unsignedToken = `${header}.${payload}`;
        const sigBuffer = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, new TextEncoder().encode(unsignedToken));
        const jwt = `${unsignedToken}.${bytesToB64u(new Uint8Array(sigBuffer))}`;

        const clientPubBytes = b64uToBytes(subscription.keys.p256dh);
        const authSecret = b64uToBytes(subscription.keys.auth);
        const serverKeyPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
        const clientKey = await crypto.subtle.importKey('raw', clientPubBytes, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
        const sharedSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: clientKey }, serverKeyPair.privateKey, 256));
        const serverPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', serverKeyPair.publicKey));

        const hkdfDerive = async (salt, ikm, info, len) => {
            const km = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
            return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: salt.length ? salt : new Uint8Array(32), info }, km, len * 8));
        };

        const prk = await hkdfDerive(authSecret, sharedSecret, concatBytes(new TextEncoder().encode('WebPush: info\0'), clientPubBytes, serverPubRaw), 32);
        const salt = crypto.getRandomValues(new Uint8Array(16));
        const cek = await hkdfDerive(salt, prk, new TextEncoder().encode('Content-Encoding: aes128gcm\0'), 16);
        const nonce = await hkdfDerive(salt, prk, new TextEncoder().encode('Content-Encoding: nonce\0'), 12);

        const paddedPlaintext = concatBytes(new TextEncoder().encode(JSON.stringify(payloadObj || {})), new Uint8Array([2]));
        const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
        const cipherBytes = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, paddedPlaintext));

        const rs = new Uint8Array(4);
        new DataView(rs.buffer).setUint32(0, 4096, false);
        const body = concatBytes(salt, rs, new Uint8Array([serverPubRaw.length]), serverPubRaw, cipherBytes);

        await fetch(subscription.endpoint, {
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
    } catch (e) {}
}

async function handleApiRequest(request, env, ctx) {
    const corsHeaders = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    };

    if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders });
    }

    try {
        if (!env || !env.chat) {
            return jsonResponse({
                success: false,
                error: 'D1 binding `env.chat` is missing in Cloudflare configuration.'
            }, corsHeaders, 500);
        }

        await ensureSchema(env);

        const url = new URL(request.url);
        const action = String(url.searchParams.get('action') || '').trim();

        switch (action) {
            case 'send_magic_link': {
                if (request.method !== 'POST') {
                    return jsonResponse({ success: false, error: 'POST required' }, corsHeaders, 405);
                }
                const body = await request.json().catch(() => ({}));
                const phone = cleanPhone(body.phone);
                const displayName = String(body.display_name || 'User').trim();
                const magicCode = String(body.magic_code || '').trim();
                const ipAddress = String(body.ip || '').trim();

                if (!phone) {
                    return jsonResponse({ success: false, error: 'Phone number is required' }, corsHeaders, 400);
                }

                const existing = await env.chat.prepare(
                    `SELECT id, phone_number, display_name, username, avatar_url, is_online
                     FROM chat_master_system
                     WHERE record_type = 'user_profile' AND phone_number = ? LIMIT 1`
                ).bind(phone).first();

                const otpId = `otp_${phone}_${Date.now()}`;
                await env.chat.prepare(`
                    INSERT INTO chat_master_system (
                        id, record_type, phone_number, display_name, magic_code, ip_address, expires_at, updated_at
                    ) VALUES (?, 'magic_code', ?, ?, ?, ?, datetime('now', '+15 minutes'), datetime('now'))
                `).bind(otpId, phone, displayName, magicCode, ipAddress).run();

                return jsonResponse({
                    success: true,
                    phone,
                    user: existing || null
                }, corsHeaders);
            }

            case 'get_user_profile': {
                if (request.method !== 'GET') {
                    return jsonResponse({ success: false, error: 'GET required' }, corsHeaders, 405);
                }
                const phone = cleanPhone(url.searchParams.get('phone'));
                if (!phone) {
                    return jsonResponse({ success: false, error: 'Phone is required' }, corsHeaders, 400);
                }

                const user = await env.chat.prepare(
                    `SELECT id, phone_number, display_name, username, avatar_url, is_online, updated_at
                     FROM chat_master_system
                     WHERE record_type = 'user_profile' AND phone_number = ? LIMIT 1`
                ).bind(phone).first();

                return jsonResponse({
                    success: true,
                    user: user || null
                }, corsHeaders);
            }

            case 'register_or_update_user': {
                if (request.method !== 'POST') {
                    return jsonResponse({ success: false, error: 'POST required' }, corsHeaders, 405);
                }
                const body = await request.json().catch(() => ({}));
                const phone = cleanPhone(body.phone || body.phone_number);
                if (!phone) {
                    return jsonResponse({ success: false, error: 'Phone is required' }, corsHeaders, 400);
                }

                const existing = await env.chat.prepare(
                    `SELECT id, display_name, username, avatar_url
                     FROM chat_master_system
                     WHERE record_type = 'user_profile' AND phone_number = ? LIMIT 1`
                ).bind(phone).first();

                const displayName = String(body.name || body.display_name || existing?.display_name || 'User').trim();
                const rawUsername = String(body.username || existing?.username || `user_${phone}`).trim().replace(/^@+/, '');
                const avatarUrl = body.avatar !== undefined
                    ? String(body.avatar || '')
                    : (body.avatar_url !== undefined ? String(body.avatar_url || '') : String(existing?.avatar_url || ''));

                if (existing) {
                    await env.chat.prepare(`
                        UPDATE chat_master_system
                        SET display_name = ?, username = ?, avatar_url = ?, is_verified = 1, is_online = 1, updated_at = datetime('now')
                        WHERE id = ?
                    `).bind(displayName, rawUsername, avatarUrl, existing.id).run();
                } else {
                    const userId = `usr_${phone}`;
                    await env.chat.prepare(`
                        INSERT INTO chat_master_system (
                            id, record_type, phone_number, display_name, username, avatar_url, is_verified, is_online, updated_at
                        ) VALUES (?, 'user_profile', ?, ?, ?, ?, 1, 1, datetime('now'))
                    `).bind(userId, phone, displayName, rawUsername, avatarUrl).run();
                }

                return jsonResponse({
                    success: true,
                    user: {
                        phone_number: phone,
                        display_name: displayName,
                        username: rawUsername,
                        avatar_url: avatarUrl,
                        is_online: 1
                    }
                }, corsHeaders);
            }

            case 'get_global_users':
            case 'admin_get_all_users': {
                if (request.method !== 'GET') {
                    return jsonResponse({ success: false, error: 'GET required' }, corsHeaders, 405);
                }
                const { results } = await env.chat.prepare(`
                    SELECT phone_number, display_name, username, avatar_url, is_online, updated_at
                    FROM chat_master_system
                    WHERE record_type = 'user_profile'
                    ORDER BY updated_at DESC LIMIT 200
                `).all();

                return jsonResponse({
                    success: true,
                    users: results || []
                }, corsHeaders);
            }

            case 'admin_delete_user': {
                if (request.method !== 'POST') {
                    return jsonResponse({ success: false, error: 'POST required' }, corsHeaders, 405);
                }
                const body = await request.json().catch(() => ({}));
                const phone = cleanPhone(body.phone_number || body.phone);
                if (!phone) {
                    return jsonResponse({ success: false, error: 'Phone number required' }, corsHeaders, 400);
                }

                await env.chat.prepare(
                    `DELETE FROM chat_master_system WHERE record_type = 'user_profile' AND phone_number = ?`
                ).bind(phone).run();

                return jsonResponse({ success: true, deleted_phone: phone }, corsHeaders);
            }

            case 'send_chat_message': {
                if (request.method !== 'POST') {
                    return jsonResponse({ success: false, error: 'POST required' }, corsHeaders, 405);
                }
                const body = await request.json().catch(() => ({}));
                const senderPhone = cleanPhone(body.sender_phone || body.phone_number);
                const receiverPhone = cleanPhone(body.receiver_phone || body.recipient_phone);
                const messageText = String(body.message_text || '').trim();
                const mediaUrl = String(body.media_url || '');
                const messageType = String(body.message_type || body.type || 'text');
                const ts = Number(body.timestamp) || Date.now();
                const msgId = String(body.id || `msg_${ts}_${Math.random().toString(36).slice(2, 8)}`);

                if (!senderPhone || !receiverPhone) {
                    return jsonResponse({ success: false, error: 'Sender and receiver phones are required' }, corsHeaders, 400);
                }
                if (!messageText && !mediaUrl) {
                    return jsonResponse({ success: false, error: 'Message text or media is required' }, corsHeaders, 400);
                }

                // ইউজার প্রোফাইল না থাকলে স্বয়ংক্রিয়ভাবে তৈরি করে নেবে যাতে অ্যাডমিন প্যানেলে নাম দেখায়
                if (senderPhone !== '666666' && senderPhone !== '999999') {
                    await env.chat.prepare(`
                        INSERT OR IGNORE INTO chat_master_system (
                            id, record_type, phone_number, display_name, username, is_verified, is_online, updated_at
                        ) VALUES (?, 'user_profile', ?, ?, ?, 1, 1, datetime('now'))
                    `).bind(`usr_${senderPhone}`, senderPhone, `Member ${senderPhone.slice(-4)}`, `user_${senderPhone}`).run();
                }

                try {
                    await env.chat.prepare(`
                        INSERT OR REPLACE INTO chat_master_system (
                            id, record_type, phone_number, recipient_phone, message_text, media_url, message_type, message_status, magic_code, created_at, updated_at
                        ) VALUES (?, 'chat_msg', ?, ?, ?, ?, ?, 'delivered', ?, datetime('now'), datetime('now'))
                    `).bind(msgId, senderPhone, receiverPhone, messageText, mediaUrl, messageType, String(ts)).run();
                } catch (insertErr) {
                    await env.chat.prepare(`
                        INSERT OR REPLACE INTO chat_master_system (
                            id, record_type, phone_number, recipient_phone, message_text, media_url, message_status, magic_code, created_at, updated_at
                        ) VALUES (?, 'chat_msg', ?, ?, ?, ?, 'delivered', ?, datetime('now'), datetime('now'))
                    `).bind(msgId, senderPhone, receiverPhone, messageText, mediaUrl, String(ts)).run();
                }

                // প্রাপকের Push Subscription থাকলে ব্যাকগ্রাউন্ডে পুশ নোটিফিকেশন পাঠানো
                if (ctx && typeof ctx.waitUntil === 'function') {
                    ctx.waitUntil((async () => {
                        try {
                            const subRow = await env.chat.prepare(
                                `SELECT message_text FROM chat_master_system WHERE record_type = 'push_sub' AND phone_number = ? LIMIT 1`
                            ).bind(receiverPhone).first();

                            if (subRow && subRow.message_text) {
                                const subObj = JSON.parse(subRow.message_text);
                                const senderInfo = await env.chat.prepare(
                                    `SELECT display_name FROM chat_master_system WHERE record_type = 'user_profile' AND phone_number = ? LIMIT 1`
                                ).bind(senderPhone).first();

                                const title = senderInfo?.display_name || (senderPhone === '666666' ? 'Custom Order Desk' : senderPhone === '999999' ? 'Support Team' : 'New Message');
                                const preview = messageType === 'text' ? messageText : `Sent a ${messageType}`;
                                await sendWebPushNotification(env, subObj, { title, body: preview, sender_phone: senderPhone });
                            }
                        } catch (e) {}
                    })());
                }

                return jsonResponse({
                    success: true,
                    id: msgId,
                    message: {
                        id: msgId,
                        sender_phone: senderPhone,
                        receiver_phone: receiverPhone,
                        message_text: messageText,
                        media_url: mediaUrl,
                        message_type: messageType,
                        timestamp: ts
                    }
                }, corsHeaders);
            }

            case 'get_chat_messages': {
                if (request.method !== 'GET') {
                    return jsonResponse({ success: false, error: 'GET required' }, corsHeaders, 405);
                }
                const userPhone = cleanPhone(url.searchParams.get('user_phone') || url.searchParams.get('phone'));
                if (!userPhone) {
                    return jsonResponse({ success: true, messages: [] }, corsHeaders);
                }

                let results = [];
                try {
                    const res = await env.chat.prepare(`
                        SELECT id, phone_number as sender_phone, recipient_phone as receiver_phone,
                               message_text, media_url, message_type, magic_code, created_at
                        FROM chat_master_system
                        WHERE record_type = 'chat_msg'
                          AND (phone_number = ? OR recipient_phone = ?)
                        ORDER BY created_at ASC LIMIT 250
                    `).bind(userPhone, userPhone).all();
                    results = res.results || [];
                } catch (selectErr) {
                    const fallbackRes = await env.chat.prepare(`
                        SELECT id, phone_number as sender_phone, recipient_phone as receiver_phone,
                               message_text, media_url, magic_code, created_at
                        FROM chat_master_system
                        WHERE record_type = 'chat_msg'
                          AND (phone_number = ? OR recipient_phone = ?)
                        ORDER BY created_at ASC LIMIT 250
                    `).bind(userPhone, userPhone).all();
                    results = fallbackRes.results || [];
                }

                const messages = results.map(row => ({
                    id: row.id,
                    sender_phone: cleanPhone(row.sender_phone),
                    receiver_phone: cleanPhone(row.receiver_phone),
                    message_text: row.message_text || '',
                    media_url: row.media_url || '',
                    message_type: row.message_type || 'text',
                    timestamp: Number(row.magic_code) || (row.created_at ? new Date(row.created_at).getTime() : Date.now())
                }));

                return jsonResponse({
                    success: true,
                    messages
                }, corsHeaders);
            }

            case 'subscribe_push': {
                if (request.method !== 'POST') {
                    return jsonResponse({ success: false, error: 'POST required' }, corsHeaders, 405);
                }
                const body = await request.json().catch(() => ({}));
                const phone = cleanPhone(body.phone || body.phone_number);
                const sub = body.subscription;

                if (!phone || !sub || !sub.endpoint) {
                    return jsonResponse({ success: false, error: 'Valid phone and subscription required' }, corsHeaders, 400);
                }

                const subId = `push_${phone}`;
                await env.chat.prepare(`
                    INSERT OR REPLACE INTO chat_master_system (
                        id, record_type, phone_number, message_text, updated_at
                    ) VALUES (?, 'push_sub', ?, ?, datetime('now'))
                `).bind(subId, phone, JSON.stringify(sub)).run();

                return jsonResponse({ success: true }, corsHeaders);
            }

            case 'delete_message': {
                if (request.method !== 'POST') {
                    return jsonResponse({ success: false, error: 'POST required' }, corsHeaders, 405);
                }
                const body = await request.json().catch(() => ({}));
                const message_id = String(body.message_id || '').trim();
                if (!message_id) {
                    return jsonResponse({ success: false, error: 'Message ID is required' }, corsHeaders, 400);
                }

                await env.chat.prepare(
                    "DELETE FROM chat_master_system WHERE id = ? AND record_type = 'chat_msg'"
                ).bind(message_id).run();

                return jsonResponse({ success: true, deleted_id: message_id }, corsHeaders);
            }

            default:
                return jsonResponse({ success: false, error: 'Invalid action' }, corsHeaders, 400);
        }
    } catch (err) {
        return jsonResponse({
            success: false,
            error: err && err.message ? err.message : 'Internal server error'
        }, corsHeaders, 500);
    }
}

// Cloudflare Pages Functions সাপোর্ট (functions/api/chat.js)
export async function onRequest(context) {
    return handleApiRequest(context.request, context.env, context);
}

// Standalone Cloudflare Worker সাপোর্ট
export default {
    async fetch(request, env, ctx) {
        return handleApiRequest(request, env, ctx);
    }
};
