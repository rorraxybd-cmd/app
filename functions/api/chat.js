// ... existing code ...
            case 'get_call_signals':
            case 'check_call_signal': {
                if (request.method !== 'GET') break;
                const receiverPhone = cleanPhone(url.searchParams.get('receiver_phone') || url.searchParams.get('phone'));
                if (!receiverPhone) return jsonResponse({ success: true, signals: [] }, corsHeaders);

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

                return jsonResponse({ success: true, signals, signal: signals[signals.length - 1] || null }, corsHeaders);
            }
// ... existing code ...
            case 'delete_message': {
                if (request.method !== 'POST') break;
                const body = await request.json();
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
// ... existing code ...
