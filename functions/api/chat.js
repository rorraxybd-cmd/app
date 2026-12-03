/**
 * Cloudflare Worker API for rorraxy.com Messenger & Admin Desk
 * Handles authentication/OTP, user profiles, global users, chat messages,
 * call signals, message deletion, and Web Push subscriptions using D1 (`env.chat`).
 */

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
                phone_number TEXT,
                recipient_phone TEXT,
                display_name TEXT,
                username TEXT,
                avatar_url TEXT,
                magic_code TEXT,
                message_text TEXT,
                media_url TEXT,
                message_type TEXT DEFAULT 'text',
                is_online INTEGER DEFAULT 1,
                expires_at TEXT,
                created_at TEXT DEFAULT (datetime('now')),
                updated_at TEXT DEFAULT (datetime('now'))
            )
        `).run();
    } catch (err) {
        console.error('Schema check error:', err);
    }
}

export default {
    async fetch(request, env, ctx) {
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
                            id, record_type, phone_number, display_name, magic_code, expires_at, updated_at
                        ) VALUES (?, 'magic_code', ?, ?, ?, datetime('now', '+15 minutes'), datetime('now'))
                    `).bind(otpId, phone, displayName, magicCode).run();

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
                            SET display_name = ?, username = ?, avatar_url = ?, is_online = 1, updated_at = datetime('now')
                            WHERE id = ?
                        `).bind(displayName, rawUsername, avatarUrl, existing.id).run();
                    } else {
                        const userId = `usr_${phone}`;
                        await env.chat.prepare(`
                            INSERT INTO chat_master_system (
                                id, record_type, phone_number, display_name, username, avatar_url, is_online, updated_at
                            ) VALUES (?, 'user_profile', ?, ?, ?, ?, 1, datetime('now'))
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

                    await env.chat.prepare(`
                        INSERT OR REPLACE INTO chat_master_system (
                            id, record_type, phone_number, recipient_phone, message_text, media_url, message_type, magic_code, created_at, updated_at
                        ) VALUES (?, 'chat_msg', ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
                    `).bind(msgId, senderPhone, receiverPhone, messageText, mediaUrl, messageType, String(ts)).run();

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

                    const { results } = await env.chat.prepare(`
                        SELECT id, phone_number as sender_phone, recipient_phone as receiver_phone,
                               message_text, media_url, message_type, magic_code, created_at
                        FROM chat_master_system
                        WHERE record_type = 'chat_msg'
                          AND (phone_number = ? OR recipient_phone = ?)
                        ORDER BY created_at ASC LIMIT 250
                    `).bind(userPhone, userPhone).all();

                    const messages = (results || []).map(row => ({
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

                case 'send_call_signal': {
                    if (request.method !== 'POST') {
                        return jsonResponse({ success: false, error: 'POST required' }, corsHeaders, 405);
                    }
                    const body = await request.json().catch(() => ({}));
                    const callerPhone = cleanPhone(body.caller_phone || body.phone_number);
                    const receiverPhone = cleanPhone(body.receiver_phone || body.recipient_phone);
                    const callType = String(body.call_type || 'audio');
                    const status = String(body.status || 'ringing');
                    const rtcData = body.rtc_data || null;
                    const ts = Number(body.timestamp) || Date.now();
                    const sigId = String(body.id || `sig_${callerPhone}_${receiverPhone}_${ts}`);

                    if (!callerPhone || !receiverPhone) {
                        return jsonResponse({ success: false, error: 'Caller and receiver phones required' }, corsHeaders, 400);
                    }

                    const payloadJson = JSON.stringify({
                        call_type: callType,
                        status,
                        rtc_data: rtcData,
                        timestamp: ts
                    });

                    await env.chat.prepare(`
                        INSERT OR REPLACE INTO chat_master_system (
                            id, record_type, phone_number, recipient_phone, magic_code, message_text, expires_at, created_at, updated_at
                        ) VALUES (?, 'call_signal', ?, ?, ?, ?, datetime('now', '+2 minutes'), datetime('now'), datetime('now'))
                    `).bind(sigId, callerPhone, receiverPhone, `${callType}:${status}`, payloadJson).run();

                    return jsonResponse({ success: true, id: sigId }, corsHeaders);
                }

                case 'get_call_signals':
                case 'check_call_signal': {
                    if (request.method !== 'GET') {
                        return jsonResponse({ success: false, error: 'GET required' }, corsHeaders, 405);
                    }
                    const receiverPhone = cleanPhone(url.searchParams.get('receiver_phone') || url.searchParams.get('phone'));
                    if (!receiverPhone) {
                        return jsonResponse({ success: true, signals: [] }, corsHeaders);
                    }

                    await env.chat.prepare(
                        "DELETE FROM chat_master_system WHERE record_type = 'call_signal' AND datetime(expires_at) <= datetime('now')"
                    ).run();

                    const { results } = await env.chat.prepare(
                        `SELECT id, phone_number as caller_phone, recipient_phone, magic_code, message_text, created_at
                         FROM chat_master_system
                         WHERE record_type = 'call_signal'
                         AND recipient_phone = ?
                         AND datetime(expires_at) > datetime('now')
                         ORDER BY updated_at ASC LIMIT 15`
                    ).bind(receiverPhone).all();

                    const signals = (results || []).map(row => {
                        let parsed = {};
                        try { parsed = JSON.parse(row.message_text || '{}'); } catch (e) {}
                        const [cType, cStatus] = String(row.magic_code || 'audio:ringing').split(':');
                        return {
                            id: row.id,
                            caller_phone: cleanPhone(row.caller_phone),
                            receiver_phone: cleanPhone(row.recipient_phone),
                            call_type: parsed.call_type || cType || 'audio',
                            status: parsed.status || cStatus || 'ringing',
                            rtc_data: parsed.rtc_data || null,
                            timestamp: parsed.timestamp || (row.created_at ? new Date(row.created_at).getTime() : Date.now())
                        };
                    });

                    return jsonResponse({
                        success: true,
                        signals,
                        signal: signals[signals.length - 1] || null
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
};
