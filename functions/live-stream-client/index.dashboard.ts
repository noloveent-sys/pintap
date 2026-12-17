// live-stream-client — Supabase Edge Function (port of the Base44
// liveStreamClient, with startLiveStream MERGED in as the `go_live` action —
// one go-live path, per the rebuild inventory's consolidation verdict).
//
// Action-dispatched studio engine:
//   create_session, start_session, end_session, save_destination,
//   get_connectors, get_session_details, toggle_destination,
//   broadcast_notification, reveal_key, sync_social_destination, go_live
//   (ex-startLiveStream).
//
// get_connectors + sync_social_destination are the sign-in connect path
// (Dec 5): social-auth/oauth-exchange sign the owner into his own
// YouTube/Facebook/Twitch/TikTok accounts and store the tokens on
// social_connectors; sync then pulls the place's stream address + key
// from the platform itself (YouTube and Facebook as the original built
// them, Twitch added Dec 5 through its own stream-key API) and arms the
// destination — no key pasting. TikTok is the honest exception: its
// sign-in never hands out a live key, so sync answers in plain words
// and the key is pasted once under Manage, like Rumble. Since Dec 17
// the sync stores only durable feed material (a YouTube ingest, never
// a broadcast; a Twitch key fetched fresh on every sync; a Facebook
// address that is a placeholder by design) and go-live refreshes all
// three against the platform before arming — see the go-live feed
// refresh note below and refreshDestinationFeedAtStart.
//
// Destination model (consolidated): the owner's reusable library lives in
// `social_destinations` (RTMP URL / stream key AES-GCM encrypted) with the
// per-session on/off flag on `live_session_destinations`. The runtime rows the
// stream actually arms from are `stream_destinations` (one row per session,
// plaintext stream_url/stream_key, `is_active` = the switch) — the same rows
// toggle-live-destination drives for mid-stream switching. toggle/sync keep
// the two models in sync; start arms ONLY stream_destinations rows of the
// session whose is_active is on. How an armed row reaches its place depends
// on the path (egress fan-out, Dec 6): on the LiveKit studio path (go_live)
// the place rides the orientation's ONE shared send-out job as an output,
// and its row carries that address in `egress_output_url`; on the Mux-native
// start_session path there is no send-out job, so the place is a Mux
// simulcast target and its row carries the target id in `external_id`.
//
// Go-live emails: the notification ROWS are written exactly as the original
// wrote them (stream_notifications banner, user_notifications, email_logs),
// and the live email itself is really sent — through Resend, the app's
// email provider, by way of the shared email helper (EMAIL_API_KEY /
// EMAIL_FROM secrets). Each email_logs row records the real outcome of
// its own send: SENT, or FAILED with the error on the row. One email per
// person per go-live (see the guard in broadcastLiveNotification).
//
// YouTube recording rule (Dec 5): every path here that turns a YouTube
// destination on for a session stops a running in-app recording —
// YouTube keeps its own copy, so nothing is recorded into Supabase
// Storage while YouTube is on (see stopRecordingForYouTube below).
//
// Go-live feed refresh (Dec 17): connect-time feed material is not
// trusted at go-live. Facebook live-video addresses are one-time (the
// Dec 13 connect's addresses were dead by the Dec 16 live and both
// Facebook places refused at publish); a YouTube destination's key
// can name a stream whose only broadcast is a stale scheduled one
// (the Dec 16 feed poured into a July 5, 2026 broadcast stuck at
// "Waiting"); a Twitch key can be reset between connect and go-live.
// So materializeLibraryDestinations — the one door every start path
// (go_live, start_session) walks through — refreshes those three
// platforms against the owner's connector before writing the
// session's runtime rows: Facebook gets a freshly minted live video,
// YouTube gets a fresh auto-start broadcast bound to its stream, and
// Twitch's key is re-fetched from Twitch. A refresh failure never
// blocks the live: the saved address is used and the failure is
// logged. See refreshDestinationFeedAtStart below.
//
// Secrets required: ENCRYPTION_KEY, MUX_TOKEN_ID, MUX_TOKEN_SECRET, and (for
// go_live's host token) LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET,
// and (for the go-live emails, via the shared helper) EMAIL_API_KEY,
// EMAIL_FROM.
// SUPABASE_URL / SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY are provided
// by the Supabase runtime.
import { createClient } from 'npm:@supabase/supabase-js@2';
// encryptSecret / decryptSecret are INLINED in this dashboard-deployed
// copy: the project's deployed function bundle has no _shared folder
// (the livekit-egress dashboard copy inlined decryptSecret the same
// way), so the shared import cannot bundle from the dashboard editor.
// Implementations are _shared/crypto.ts verbatim in behavior (PBKDF2
// 100k iterations, SHA-256 -> AES-GCM-256, wire format base64(
// "Salted__" + salt(16) + iv(12) + ciphertext )), using only the
// runtime's built-in Web Crypto + btoa/atob for base64.
function encodeBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function getCryptoKey(secret: string, salt: Uint8Array) {
  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'PBKDF2' },
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt as BufferSource,
      iterations: 100000,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function encryptSecret(text: string, secretKey: string): Promise<string | null> {
  if (!text) return null;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await getCryptoKey(secretKey, salt);

  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoder = new TextEncoder();
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    encoder.encode(text),
  );

  // Format: "Salted__" (8) + Salt (16) + IV (12) + Ciphertext
  const header = new TextEncoder().encode('Salted__');
  const combined = new Uint8Array(header.length + salt.length + iv.length + encrypted.byteLength);
  combined.set(header);
  combined.set(salt, header.length);
  combined.set(iv, header.length + salt.length);
  combined.set(new Uint8Array(encrypted), header.length + salt.length + iv.length);

  return encodeBase64(combined);
}

async function decryptSecret(encryptedBase64: string, secretKey: string): Promise<string | null> {
  if (!encryptedBase64) return null;
  try {
    const combined = decodeBase64(encryptedBase64);
    const decoder = new TextDecoder();

    // Check for OpenSSL-style header "Salted__"
    let key: CryptoKey;
    let iv: Uint8Array;
    let data: Uint8Array;
    const headerStr = decoder.decode(combined.slice(0, 8));

    if (headerStr === 'Salted__') {
      const salt = combined.slice(8, 24);
      key = await getCryptoKey(secretKey, salt);
      iv = combined.slice(24, 36);
      data = combined.slice(36);
    } else {
      // Legacy: Hardcoded salt
      const legacySalt = new TextEncoder().encode('base44-mux-salt');
      key = await getCryptoKey(secretKey, legacySalt);
      iv = combined.slice(0, 12);
      data = combined.slice(12);
    }

    const decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      key,
      data as BufferSource,
    );
    return decoder.decode(decrypted);
  } catch (e) {
    console.error('Decryption failed:', e);
    return null;
  }
}
// sendEmail is INLINED in this dashboard-deployed copy (from
// _shared/email.ts): the deployed function bundle has no _shared folder.
// It is the ONE email integration point: Resend behind EMAIL_API_KEY /
// EMAIL_FROM; with no key set it logs and returns { skipped: true } —
// no send is ever faked.
interface SendEmailInput {
  to: string;
  subject: string;
  html?: string;
  text?: string;
}

type SendEmailResult =
  | { skipped: true }
  | { skipped: false; id?: string; provider: 'resend'; raw: unknown };

async function sendEmail({ to, subject, html, text }: SendEmailInput): Promise<SendEmailResult> {
  const apiKey = Deno.env.get('EMAIL_API_KEY');
  if (!apiKey) {
    console.log('email skipped: provider not configured');
    return { skipped: true };
  }

  const from = Deno.env.get('EMAIL_FROM');
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from,
      to: [to],
      subject,
      ...(html ? { html } : {}),
      ...(text ? { text } : {}),
    }),
  });

  const raw = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message =
      (raw as { message?: string; error?: string })?.message ||
      (raw as { error?: string })?.error ||
      `Email provider request failed (HTTP ${response.status})`;
    throw new Error(message);
  }

  return { skipped: false, id: (raw as { id?: string })?.id, provider: 'resend', raw };
}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function newId(): string {
  // 24-char hex, matching the id style of the imported Base44 rows.
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

type Admin = ReturnType<typeof createClient>;

async function getRow(admin: Admin, table: string, id: string) {
  const { data } = await admin.from(table).select('*').eq('id', id).maybeSingle();
  return data as any;
}

async function filterRows(
  admin: Admin,
  table: string,
  filters: Record<string, unknown>,
  sort?: string,
  limit?: number,
) {
  let query: any = admin.from(table).select('*');
  for (const [key, value] of Object.entries(filters)) query = query.eq(key, value);
  if (sort) {
    const descending = sort.startsWith('-');
    query = query.order(descending ? sort.slice(1) : sort, { ascending: !descending });
  }
  if (limit) query = query.limit(limit);
  const { data, error } = await query;
  if (error) throw error;
  return (data || []) as any[];
}

async function insertRow(admin: Admin, table: string, values: Record<string, unknown>) {
  const row = { id: newId(), ...values };
  const { data, error } = await admin.from(table).insert(row).select().single();
  if (error) throw error;
  return data as any;
}

async function updateRow(admin: Admin, table: string, id: string, values: Record<string, unknown>) {
  const { data, error } = await admin
    .from(table)
    .update({ ...values, updated_date: new Date().toISOString() })
    .eq('id', id)
    .select()
    .single();
  if (error) throw error;
  return data as any;
}

// Mint the LiveKit host token for a session room. go_live returns one
// both for a freshly created session and for the idempotent
// existing-session return, so the mint lives in exactly one place.
async function mintHostToken(profile: any, roomName: string) {
  const livekitHost = Deno.env.get('LIVEKIT_URL');
  const apiKey = Deno.env.get('LIVEKIT_API_KEY');
  const apiSecret = Deno.env.get('LIVEKIT_API_SECRET');

  let hostToken = null;
  let liveKitUrl = null;

  if (livekitHost && apiKey && apiSecret) {
    const { AccessToken } = await import('npm:livekit-server-sdk@2.6.0');
    const token = new AccessToken(apiKey, apiSecret, {
      identity: `host_${profile.id}`,
      name: profile.full_name || 'Host',
      ttl: 60 * 60,
    });
    token.addGrant({ roomJoin: true, room: roomName, canPublish: true, canPublishData: true, canSubscribe: true, roomAdmin: true });
    hostToken = await token.toJwt();
    liveKitUrl = livekitHost.startsWith('http') ? livekitHost.replace('http', 'ws') : livekitHost;
  }

  return { hostToken, liveKitUrl };
}

// --- Email Template Helper (the HTML broadcastLiveNotification sends) ---
function getLiveEmailHtml(session: any, settings: any, watchUrl: string) {
  const siteName = settings.site_name || 'Media Hub';
  const logoUrl = settings.logo_url || 'https://base44.com/logo_v2.svg';
  const heroImage = session.active_branding?.background_url || settings.hero_image || settings.logo_url || 'https://images.unsplash.com/photo-1493225457124-a3eb161ffa5f?auto=format&fit=crop&w=1200&q=80';
  const primaryColor = settings.theme?.primary_color || '#ef4444';
  const secondaryColor = settings.theme?.secondary_color || '#f59e0b';

  return `
    <div style="margin:0; padding:24px; background:#070707; font-family:Arial,sans-serif; color:#ffffff;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px; margin:0 auto; border-collapse:collapse; background:#111111; border:1px solid #222222; border-radius:20px; overflow:hidden;">
        <tr>
          <td style="padding:24px 24px 12px; text-align:center;">
            <img src="${logoUrl}" alt="${siteName}" width="160" style="max-width:160px; height:auto; display:inline-block;" />
          </td>
        </tr>
        <tr>
          <td>
            <img src="${heroImage}" alt="${session.title}" width="600" style="display:block; width:100%; max-width:600px; height:auto;" />
          </td>
        </tr>
        <tr>
          <td style="padding:28px 24px 32px; text-align:center; background:linear-gradient(180deg, rgba(239,68,68,0.08), rgba(245,158,11,0.04));">
            <div style="display:inline-block; margin-bottom:16px; padding:6px 14px; border-radius:999px; background:${primaryColor}; color:#ffffff; font-size:12px; font-weight:700; letter-spacing:0.08em;">LIVE NOW</div>
            <h1 style="margin:0 0 12px; font-size:30px; line-height:1.2; color:#ffffff;">${session.title}</h1>
            ${session.description ? `<p style="margin:0 0 24px; font-size:15px; line-height:1.6; color:#d4d4d8;">${session.description}</p>` : ''}
            <a href="${watchUrl}" style="display:inline-block; padding:16px 28px; border-radius:12px; background:${primaryColor}; color:#ffffff; text-decoration:none; font-size:16px; font-weight:700;">Join Live Now</a>
            <p style="margin:18px 0 0; font-size:12px; color:#9ca3af;">Or open this link: <a href="${watchUrl}" style="color:${secondaryColor}; text-decoration:none;">${watchUrl}</a></p>
            <p style="margin:20px 0 0; font-size:12px; color:#71717a;">You received this because live stream alerts are enabled on your account.</p>
          </td>
        </tr>
      </table>
    </div>
    `;
}

// --- Notification Helper ---
// Same rows as the original broadcastLiveNotification, and the live email
// is sent for real through the shared email helper (Resend): one send per
// recipient, each logged to email_logs with its real outcome. A send
// failure is caught per recipient and never breaks the go-live — the
// helper itself is wrapped so a notification problem can only ever
// answer { success: false }, never throw into the start flow.
async function broadcastLiveNotification(admin: Admin, session: any, videoId: string | null, hostUrl: string) {
  try {
    console.log(`[Notification] Broadcasting for session: ${session.id}`);

    // Fetch settings for email template
    const settingsList = await filterRows(admin, 'site_settings', {}, undefined, 1);
    const settings = settingsList[0] || {};
    const watchUrl = videoId ? `${hostUrl}/VideoPlayer?id=${videoId}&sid=${session.id}` : `${hostUrl}/VideoPlayer?sid=${session.id}`;
    // The one HTML email every recipient gets, rendered once up front.
    const emailHtml = getLiveEmailHtml(session, settings, watchUrl);

    // 1. Clear stale notifications
    const staleNotifs = await filterRows(admin, 'stream_notifications', { is_live: true });
    for (const sn of staleNotifs) {
      if (sn.stream_url && sn.stream_url.includes(session.id)) continue; // Keep current if exists (idempotency)
      await updateRow(admin, 'stream_notifications', sn.id, { is_live: false, ended_at: new Date().toISOString() });
    }

    // 2. Create Global Banner Notification
    // Check if already exists to prevent duplicates
    const existing = await filterRows(admin, 'stream_notifications', {
      is_live: true,
      title: session.title,
    });

    if (existing.length === 0) {
      await insertRow(admin, 'stream_notifications', {
        title: session.title || 'Live Stream',
        message: 'We are live! Click to watch now.',
        stream_url: `/VideoPlayer?sid=${session.id}`,
        video_id: videoId,
        is_live: true,
        started_at: new Date().toISOString(),
      });
      console.log(`[Notification] Banner created`);
    } else {
      console.log(`[Notification] Banner already exists, skipping`);
    }

    // 3. User Notifications (Push/In-App + Email)
    const allPrefs = await filterRows(admin, 'notification_preferences', {});
    const allUsers = await filterRows(admin, 'profiles', {});
    const usersToNotify = allUsers.filter((currentUser: any) => {
      const pref = allPrefs.find((item: any) => item.user_id === currentUser.id);
      return currentUser.email && (!pref || pref.notify_live_started !== false);
    });

    // One email per person per go-live: anyone who already has a
    // LIVE_STARTED email_logs row for this session was emailed by an
    // earlier run of this helper (a repeated start_session, or the
    // manual broadcast action after the go-live run) and is not
    // emailed again — the same existence guard the banner creation
    // above uses, read from the rows the first run wrote.
    const priorEmailLogs = await filterRows(admin, 'email_logs', {
      session_id: session.id,
      email_type: 'LIVE_STARTED',
    });
    const alreadyEmailed = new Set(priorEmailLogs.map((row: any) => row.sent_to_user_id));

    const userNotifications = [];
    const emailLogs = [];
    let emailsSent = 0;
    let emailsFailed = 0;

    for (const currentUser of usersToNotify) {
      userNotifications.push({
        id: newId(),
        user_id: currentUser.id,
        user_email: currentUser.email,
        title: session.title || 'Live Stream Started',
        message: 'The broadcast has started. Click here to join!',
        type: 'stream',
        link: `/VideoPlayer?sid=${session.id}`,
        is_read: false,
      });

      if (alreadyEmailed.has(currentUser.id)) continue;

      // Send the live email through the shared helper (Resend), the
      // way the original sent through Base44, and log the real
      // outcome on the person's row. A failure for one person is
      // caught here: it lands on their row and never stops the sends
      // for everyone else, or the go-live itself.
      const emailLog: Record<string, any> = {
        id: newId(),
        session_id: session.id,
        email_type: 'LIVE_STARTED',
        sent_to_user_id: currentUser.id,
        sent_to_email: currentUser.email,
        sent_at: new Date().toISOString(),
        status: 'FAILED',
      };
      try {
        const result = await sendEmail({
          to: currentUser.email,
          subject: `We're live now: ${session.title || 'Live Stream'}`,
          html: emailHtml,
        });
        if (result.skipped) {
          // Provider not configured: nothing was sent. email_logs.status
          // only carries SENT / FAILED, so this is logged as FAILED with
          // the reason in the error column (the same call
          // send-live-notification-email makes).
          emailLog.error = 'email skipped: provider not configured';
          emailsFailed++;
        } else {
          emailLog.status = 'SENT';
          emailsSent++;
        }
      } catch (sendError: any) {
        console.error('[Notification] Live email failed:', currentUser.email, sendError);
        emailLog.error = sendError?.message || 'Unknown error';
        emailsFailed++;
      }
      emailLogs.push(emailLog);
    }

    if (userNotifications.length > 0) {
      const { error } = await admin.from('user_notifications').insert(userNotifications);
      if (error) throw error;
    }

    if (emailLogs.length > 0) {
      const { error } = await admin.from('email_logs').insert(emailLogs);
      if (error) throw error;
    }

    console.log(`[Notification] Sent live alerts to ${usersToNotify.length} users (emails: ${emailsSent} sent, ${emailsFailed} failed)`);
    return { success: true, count: usersToNotify.length, emailsSent, emailsFailed };
  } catch (e: any) {
    console.error('[Notification] Failed:', e);
    return { success: false, error: e.message };
  }
}

// --- Mux API Helpers ---
const MUX_BASE = 'https://api.mux.com/video/v1';

function getMuxAuth() {
  const tokenId = Deno.env.get('MUX_TOKEN_ID');
  const tokenSecret = Deno.env.get('MUX_TOKEN_SECRET');
  if (!tokenId || !tokenSecret) throw new Error('Missing Mux Credentials');
  return `Basic ${btoa(`${tokenId}:${tokenSecret}`)}`;
}

async function createMuxLiveStream(extra: Record<string, unknown> = {}) {
  const res = await fetch(`${MUX_BASE}/live-streams`, {
    method: 'POST',
    headers: {
      'Authorization': getMuxAuth(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      playback_policy: ['public'],
      new_asset_settings: { playback_policy: ['public'] },
      latency_mode: 'low',
      ...extra,
    }),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Mux Create Failed: ${err}`);
  }
  return (await res.json()).data;
}

async function createMuxSimulcastTarget(liveStreamId: string, url: string, streamKey?: string) {
  const payload: Record<string, unknown> = { url };
  if (streamKey) payload.stream_key = streamKey;

  const res = await fetch(`${MUX_BASE}/live-streams/${liveStreamId}/simulcast-targets`, {
    method: 'POST',
    headers: {
      'Authorization': getMuxAuth(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Mux Simulcast Create Failed: ${err}`);
  }
  return (await res.json()).data;
}

async function deleteMuxSimulcastTarget(liveStreamId: string, simulcastTargetId: string) {
  const res = await fetch(`${MUX_BASE}/live-streams/${liveStreamId}/simulcast-targets/${simulcastTargetId}`, {
    method: 'DELETE',
    headers: { 'Authorization': getMuxAuth() },
  });
  if (!res.ok && res.status !== 404) {
    const err = await res.text();
    throw new Error(`Mux Simulcast Delete Failed: ${err}`);
  }
}

// --- Dual layout (Dec 5): which feed a destination gets ---
// Every destination is fed from one of two Mux live streams on the
// session: the regular 16:9 stream (mux_live_stream_id) or the
// vertical 9:16 stream (mux_vertical_live_stream_id). The default is
// by platform — TikTok takes the vertical feed, everything else the
// regular feed — and the host can flip any destination's feed in the
// studio; the flipped choice lives on the runtime row's `orientation`
// and wins over the default everywhere below.
function defaultOrientationForPlatform(platform: unknown): 'regular' | 'vertical' {
  return String(platform || '').toLowerCase() === 'tiktok' ? 'vertical' : 'regular';
}

function orientationOfDestination(row: any): 'regular' | 'vertical' {
  if (row?.orientation === 'vertical' || row?.orientation === 'regular') return row.orientation;
  return defaultOrientationForPlatform(row?.platform);
}

// --- Picture choice (Dec 5): which pictures the SHOW sends out ---
// Above the per-destination feed sits the show's own pick, stored on
// the session row (live_sessions.picture_choice) and sent by the
// studio with go_live: 'landscape' (the wide picture only),
// 'vertical' (the tall picture only) or 'both'. A destination whose
// feed is not in the choice does not go out — it is never armed, on
// any path. A session row with no choice stored (written before the
// choice existed) falls back to following its places: both when a
// switched-on destination takes the vertical feed, landscape
// otherwise — the behavior shows have always had. The studio carries
// the same rules in app/src/components/studio/pictureChoice.js.
type PictureChoice = 'landscape' | 'vertical' | 'both';

function normalizePictureChoice(value: unknown): PictureChoice | null {
  return value === 'landscape' || value === 'vertical' || value === 'both' ? value : null;
}

function choiceSendsLandscape(choice: PictureChoice | null): boolean {
  return choice !== 'vertical';
}

function choiceSendsVertical(choice: PictureChoice | null): boolean {
  return choice === 'vertical' || choice === 'both';
}

function defaultPictureChoice(rows: any[]): PictureChoice {
  return (rows || []).some((row: any) => row?.is_active !== false && orientationOfDestination(row) === 'vertical')
    ? 'both'
    : 'landscape';
}

function resolvePictureChoice(stored: unknown, rows: any[]): PictureChoice {
  return normalizePictureChoice(stored) || defaultPictureChoice(rows);
}

function destinationGoesOut(choice: PictureChoice, row: any): boolean {
  return orientationOfDestination(row) === 'vertical'
    ? choiceSendsVertical(choice)
    : choiceSendsLandscape(choice);
}

// Does a YouTube destination go out on this session at all? The
// switch/sync paths below stop a running recording when YouTube is
// turned on — but only a YouTube that actually goes out keeps its own
// copy. Under a vertical-only choice YouTube (a wide-picture place)
// never goes out, so its being switched on must not stop anything.
async function youtubeGoesOut(admin: Admin, sessionId: string): Promise<boolean> {
  const session = await getRow(admin, 'live_sessions', sessionId);
  if (!session) return false;
  const choice = resolvePictureChoice(session.picture_choice, [{ platform: 'youtube', is_active: true }]);
  return destinationGoesOut(choice, { platform: 'youtube' });
}

// Why a destination did not go out, in the host's words — the studio
// shows this rather than letting a switched-on place look broken.
function pictureChoiceSkipNote(choice: PictureChoice, row: any): string {
  return orientationOfDestination(row) === 'vertical'
    ? 'This place takes the vertical picture, and this show is set to send the wide picture only, so it did not get the show.'
    : 'This place takes the wide picture, and this show is set to send the vertical picture only, so it did not get the show.';
}

// The session's second Mux live stream, created lazily the first time
// a vertical destination needs it (a session with no vertical
// destination never gets one — the single-layout flow is untouched).
// Same settings as the go-live stream. Returns the (possibly updated)
// session; on Mux failure the vertical fields stay null and the
// caller marks the vertical destinations in error rather than
// pretending they are fed.
async function ensureVerticalMuxStream(admin: Admin, session: any, encryptionKey: string) {
  if (session.mux_vertical_live_stream_id) return session;
  try {
    const muxStream = await createMuxLiveStream({ reconnect_window: 120 });
    const values = {
      mux_vertical_live_stream_id: muxStream?.id || null,
      mux_vertical_stream_key_encrypted: muxStream?.stream_key ? await encryptSecret(muxStream.stream_key, encryptionKey) : null,
      mux_vertical_playback_id: muxStream?.playback_ids?.[0]?.id || null,
    };
    if (values.mux_vertical_live_stream_id) {
      await updateRow(admin, 'live_sessions', session.id, values);
      Object.assign(session, values);
    }
  } catch (e) {
    console.error('Vertical Mux stream creation failed', e);
  }
  return session;
}

// --- Platform feed helpers (connect + go-live refresh) ---
// The platform calls that produce a destination's feed material,
// shared by the connect-time sync (sync_social_destination) and the
// go-live refresh (refreshDestinationFeedAtStart) so the two can
// never drift into different shapes of the same call.

async function getPlatformConnector(admin: Admin, ownerId: string, platform: string) {
  if (!ownerId) return null;
  const connectors = await filterRows(admin, 'social_connectors', {
    user_id: ownerId,
    platform: platform,
    is_connected: true,
  });
  return connectors[0] || null;
}

// Mint a Facebook live video and split its stream address into the
// RTMP base + key the destination rows carry. Facebook's stream_url
// looks like rtmps://live-api-s.facebook.com:443/rtmp/KEY. The video
// (and therefore the address) is ONE-TIME: it dies with that
// broadcast, which is why go-live mints a fresh one per session.
async function mintFacebookLiveVideo(accessToken: string, title: string, description: string) {
  const resp = await fetch(`https://graph.facebook.com/v18.0/me/live_videos?status=LIVE_NOW`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      description: description,
      title: title,
    }),
  });
  const data = await resp.json();
  if (data.error) throw new Error('Facebook API Error: ' + data.error.message);

  // data.stream_url is the RTMP URL (often includes key)
  // Separate if needed, or store as is.
  // Mux needs URL and Key separated usually, or URL with Key.
  // FB stream_url usually looks like: rtmps://live-api-s.facebook.com:443/rtmp/KEY
  // So we can parse it.
  const fullUrl = data.stream_url;
  const lastSlash = fullUrl.lastIndexOf('/');
  return {
    rtmpUrl: fullUrl.substring(0, lastSlash),
    streamKey: fullUrl.substring(lastSlash + 1),
    liveVideoId: data.id || null,
  };
}

// A YouTube ingest (liveStream): the reusable feed material a
// destination stores. Its address + key do not die; broadcasts come
// and go on top of it.
function youtubeIngestFromItem(item: any) {
  return {
    streamId: item.id as string,
    rtmpUrl: item.cdn.ingestionInfo.ingestionAddress as string,
    streamKey: item.cdn.ingestionInfo.streamName as string,
  };
}

async function listYoutubeIngests(accessToken: string) {
  const resp = await fetch('https://www.googleapis.com/youtube/v3/liveStreams?part=snippet,cdn&mine=true', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const data = await resp.json();
  if (data.error) throw new Error('YouTube API Error: ' + data.error.message);
  return ((data.items || []) as any[]).map(youtubeIngestFromItem);
}

async function createYoutubeIngest(accessToken: string, title: string) {
  const resp = await fetch('https://www.googleapis.com/youtube/v3/liveStreams?part=snippet,cdn', {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      snippet: { title: title },
      cdn: { ingestionType: 'rtmp', frameRate: 'variable', resolution: 'variable' },
    }),
  });
  const data = await resp.json();
  if (data.error) throw new Error('YouTube API Error: ' + data.error.message);
  return youtubeIngestFromItem(data);
}

// Create a NEW YouTube broadcast bound to the given stream, with
// auto-start (and auto-stop) on: the moment the feed reaches the
// stream, YouTube opens THIS broadcast on its own — no Studio press,
// and never a pre-existing scheduled broadcast (the Dec 16 failure:
// the first upcoming broadcast on the podcast account is a stale
// July 5, 2026 one that sits at "Waiting" forever).
async function createYoutubeAutoStartBroadcast(accessToken: string, streamId: string, title: string) {
  const createResp = await fetch('https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet,status,contentDetails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      snippet: {
        title: title,
        scheduledStartTime: new Date().toISOString(),
      },
      status: {
        privacyStatus: 'public',
        selfDeclaredMadeForKids: false,
      },
      contentDetails: {
        enableAutoStart: true,
        enableAutoStop: true,
      },
    }),
  });
  const created = await createResp.json();
  if (created.error) throw new Error('YouTube API Error: ' + created.error.message);

  const bindResp = await fetch(
    `https://www.googleapis.com/youtube/v3/liveBroadcasts/bind?id=${encodeURIComponent(created.id)}&part=id,contentDetails&streamId=${encodeURIComponent(streamId)}`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
    },
  );
  const bound = await bindResp.json();
  if (bound.error) throw new Error('YouTube API Error: ' + bound.error.message);
  return created.id as string;
}

// Twitch hands the channel's stream key to the account's own apps
// through its API (Helix "Get Stream Key" — the sign-in asks for the
// channel:manage:broadcast permission, which is what lets this call
// work). This fetch runs on EVERY sync and again at go-live, so the
// key the app carries is always the channel's current one.
async function fetchTwitchStreamKey(accessToken: string, platformUserId: string) {
  const clientId = Deno.env.get('TWITCH_CLIENT_ID');
  if (!clientId) throw new Error('Twitch sign-in is not turned on for the app yet');
  if (!platformUserId) throw new Error('Twitch account is signed in but its channel is unknown — sign in to Twitch again.');

  const keyRes = await fetch(`https://api.twitch.tv/helix/streams/key?broadcaster_id=${encodeURIComponent(platformUserId)}`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Client-Id': clientId,
    },
  });
  const keyData = await keyRes.json();
  if (!keyRes.ok || !keyData.data?.[0]?.stream_key) {
    throw new Error('Twitch did not hand over a stream key. Sign in to Twitch again and try once more.');
  }
  return keyData.data[0].stream_key as string;
}

// --- Go-live feed refresh (Dec 17) ---
// Rebuild a destination's feed material for THIS session, against the
// platform itself, using the owner's stored sign-in. Returns the
// fresh { rtmpUrl, streamKey } the session's runtime row must carry,
// or null when the platform needs no refresh, no connector exists, or
// the refresh failed (the caller then starts with the saved address —
// a refresh failure is logged, never allowed to block the live).
// A successful refresh also rewrites the library row, so no later
// read (a mid-session toggle sync, the next materialize) can pick the
// stale material back up.
async function refreshDestinationFeedAtStart(
  admin: Admin,
  session: any,
  dest: any,
  current: { rtmpUrl: string; streamKey: string },
  encryptionKey: string,
): Promise<{ rtmpUrl: string; streamKey: string } | null> {
  const platform = String(dest.platform || '').toLowerCase();
  if (!['facebook', 'youtube', 'twitch'].includes(platform)) return null;
  try {
    const connector = await getPlatformConnector(admin, session.created_by_user_id, platform);
    if (!connector) return null;
    const accessToken = await decryptSecret(connector.access_token_encrypted, encryptionKey);
    if (!accessToken) return null;

    if (platform === 'facebook') {
      // A Facebook stream address lives and dies with ONE live
      // video. The connect-time video's address (and any earlier
      // session's) is dead by now, so mint a fresh live video for
      // this session and hand its address to the runtime row.
      const fresh = await mintFacebookLiveVideo(
        accessToken,
        session.title || 'Live Stream',
        session.description || 'Live Stream via Pintap',
      );
      await updateRow(admin, 'social_destinations', dest.id, {
        rtmp_url_encrypted: await encryptSecret(fresh.rtmpUrl, encryptionKey),
        stream_key_encrypted: fresh.streamKey ? await encryptSecret(fresh.streamKey, encryptionKey) : null,
      });
      console.log(`[go-live refresh] facebook destination ${dest.id}: minted fresh live video ${fresh.liveVideoId || '(id unknown)'} for session ${session.id}`);
      return { rtmpUrl: fresh.rtmpUrl, streamKey: fresh.streamKey };
    }

    if (platform === 'youtube') {
      // The destination's ingest is reusable, but the broadcast that
      // receives the feed must be NEW for this session, bound to the
      // ingest, with auto-start on — never the account's first
      // upcoming broadcast (a stale scheduled one sits at "Waiting"
      // forever and the feed pours into nothing). The ingest the
      // destination's key names is preferred; if that key names a
      // stream that is gone, the channel's first stream is adopted
      // (and the library row rewritten to match); if the channel has
      // no stream at all, one is created.
      const ingests = await listYoutubeIngests(accessToken);
      let ingest = ingests.find((s) => s.streamKey === current.streamKey) || ingests[0] || null;
      if (!ingest) {
        ingest = await createYoutubeIngest(accessToken, `${connector.platform_user_name || 'Pintap'} — studio stream`);
      }
      const pair = { rtmpUrl: ingest.rtmpUrl, streamKey: ingest.streamKey };
      const broadcastId = await createYoutubeAutoStartBroadcast(accessToken, ingest.streamId, session.title || 'Live Stream');
      if (pair.rtmpUrl !== current.rtmpUrl || pair.streamKey !== current.streamKey) {
        await updateRow(admin, 'social_destinations', dest.id, {
          rtmp_url_encrypted: await encryptSecret(pair.rtmpUrl, encryptionKey),
          stream_key_encrypted: await encryptSecret(pair.streamKey, encryptionKey),
        });
      }
      console.log(`[go-live refresh] youtube destination ${dest.id}: created auto-start broadcast ${broadcastId} bound to stream ${ingest.streamId} for session ${session.id}`);
      return pair;
    }

    // twitch: the key Twitch holds TODAY, re-fetched on every start —
    // a key reset since the connect can never reach the air.
    const freshKey = await fetchTwitchStreamKey(accessToken, connector.platform_user_id);
    if (freshKey === current.streamKey) return null;
    await updateRow(admin, 'social_destinations', dest.id, {
      stream_key_encrypted: await encryptSecret(freshKey, encryptionKey),
    });
    console.log(`[go-live refresh] twitch destination ${dest.id}: stream key re-fetched from Twitch for session ${session.id}`);
    return { rtmpUrl: current.rtmpUrl || 'rtmp://live.twitch.tv/app', streamKey: freshKey };
  } catch (e) {
    console.error(`[go-live refresh] ${platform} destination ${dest.id}: refresh failed, starting with the saved address`, e);
    return null;
  }
}

// --- Saved-destination materialization ---
// Turn the owner's saved destination library (social_destinations)
// into this session's runtime rows (stream_destinations). A library
// destination whose switch is on by default joins every new session
// on its own: a join row is written for the session, then the runtime
// row is materialized from the decrypted library values. This is what
// makes a destination saved ONCE in the studio — before any session
// exists — actually stream on the next live. (Before this, the studio
// wrote runtime rows directly against a session id that only exists
// while a live is running, so a pre-live save could never be written
// at all: the runtime table's stream_session_id is NOT NULL and the
// insert died on it, silently — see DESTINATION_SAVE_FIX_DEC5.md.)
async function materializeLibraryDestinations(admin: Admin, session: any, encryptionKey: string) {
  const ownerId = session.created_by_user_id;
  if (!ownerId) return;

  const library = await filterRows(admin, 'social_destinations', { owner_user_id: ownerId });
  const joins = await filterRows(admin, 'live_session_destinations', { live_session_id: session.id });

  // Switched-on library destinations join this session automatically.
  for (const dest of library) {
    if (dest.is_enabled_default !== true) continue;
    if (joins.find((j: any) => j.social_destination_id === dest.id)) continue;
    const join = await insertRow(admin, 'live_session_destinations', {
      live_session_id: session.id,
      social_destination_id: dest.id,
      is_enabled_for_session: true,
      status: 'pending',
    });
    joins.push(join);
  }

  // Materialize runtime rows from enabled joins. A destination with
  // no runtime row gets one; a destination that already has one keeps
  // it — except that a platform whose feed material goes stale
  // (Facebook, YouTube, Twitch — see refreshDestinationFeedAtStart)
  // has its row rewritten with the refreshed address, so a row
  // materialized earlier can never carry a dead address onto the air.
  const enabledJoins = joins.filter((j: any) => j.is_enabled_for_session === true);
  const runtimeRows = await filterRows(admin, 'stream_destinations', { stream_session_id: session.id });
  for (const join of enabledJoins) {
    const dest = await getRow(admin, 'social_destinations', join.social_destination_id);
    if (!dest) continue;
    const existingRow = runtimeRows.find((r: any) => r.auth_data?.social_destination_id === dest.id);
    let rtmpUrl = await decryptSecret(dest.rtmp_url_encrypted, encryptionKey);
    if (!rtmpUrl) continue;
    let streamKey = dest.stream_key_encrypted ? await decryptSecret(dest.stream_key_encrypted, encryptionKey) : '';
    const refreshed = await refreshDestinationFeedAtStart(
      admin,
      session,
      dest,
      { rtmpUrl, streamKey: streamKey || '' },
      encryptionKey,
    );
    if (refreshed) {
      rtmpUrl = refreshed.rtmpUrl;
      streamKey = refreshed.streamKey;
    }
    if (existingRow) {
      if (refreshed) {
        await updateRow(admin, 'stream_destinations', existingRow.id, {
          stream_url: rtmpUrl,
          stream_key: streamKey || null,
        });
      }
      continue;
    }
    await insertRow(admin, 'stream_destinations', {
      stream_session_id: session.id,
      platform: dest.platform,
      stream_url: rtmpUrl,
      stream_key: streamKey || null,
      account_name: dest.display_name,
      is_active: true,
      status: 'pending',
      orientation: defaultOrientationForPlatform(dest.platform),
      auth_data: { social_destination_id: dest.id },
    });
  }
}

// --- Destination arming (consolidated model, start_session path) ---
// Materialize stream_destinations runtime rows from the session's enabled
// library destinations, then arm Mux simulcast targets for every
// stream_destinations row of the session whose is_active switch is on,
// storing each created target id on the row's external_id. This is the
// Mux-native path's own fan-out and it is unchanged by the Dec 6 egress
// fan-out: a start_session live has no LiveKit send-out job, so Mux
// targets are the only way its places can be fed. (go_live arms its
// places onto the shared send-out jobs instead — see the go_live
// action.)
async function armSessionDestinations(admin: Admin, session: any, encryptionKey: string) {
  const results: any[] = [];
  if (!session.mux_live_stream_id) return results;

  await materializeLibraryDestinations(admin, session, encryptionKey);
  const joins = await filterRows(admin, 'live_session_destinations', {
    live_session_id: session.id,
    is_enabled_for_session: true,
  });
  const runtimeRows = await filterRows(admin, 'stream_destinations', { stream_session_id: session.id });

  // Arm every switched-on runtime row that isn't already live.
  const armedRows = runtimeRows.filter((r: any) => r.is_active === true);

  // The show's picture choice is the master over this arming: a
  // switched-on row whose feed is not one of the pictures this show
  // sends is NOT armed. It is reported as skipped, with the reason in
  // plain words — never silently dropped, and never armed onto a
  // picture the show is not sending.
  const pictureChoice = resolvePictureChoice(session.picture_choice, armedRows);
  const goingOutRows = armedRows.filter((r: any) => destinationGoesOut(pictureChoice, r));
  for (const row of armedRows) {
    if (destinationGoesOut(pictureChoice, row)) continue;
    results.push({
      id: row.auth_data?.social_destination_id || row.id,
      status: 'skipped',
      error: pictureChoiceSkipNote(pictureChoice, row),
    });
  }

  // A vertical destination arms on the session's vertical Mux stream,
  // which exists only because a vertical destination needs it — make
  // sure it is there before the arming loop reaches one.
  if (goingOutRows.some((r: any) => orientationOfDestination(r) === 'vertical')) {
    await ensureVerticalMuxStream(admin, session, encryptionKey);
  }

  for (const row of goingOutRows) {
    const join = joins.find((j: any) => j.social_destination_id === row.auth_data?.social_destination_id);
    if (row.status === 'live' && row.external_id) {
      results.push({ id: row.auth_data?.social_destination_id || row.id, status: 'active' });
      continue;
    }
    try {
      const orientation = orientationOfDestination(row);
      const targetStreamId = orientation === 'vertical' ? session.mux_vertical_live_stream_id : session.mux_live_stream_id;
      if (!targetStreamId) {
        throw new Error(orientation === 'vertical'
          ? 'The vertical stream for this live could not be created, so this destination has no feed to join.'
          : 'This live has no stream for the destination to join.');
      }
      const target = await createMuxSimulcastTarget(targetStreamId, row.stream_url, row.stream_key || undefined);
      await updateRow(admin, 'stream_destinations', row.id, {
        external_id: target.id,
        status: 'live',
      });
      if (join) {
        await updateRow(admin, 'live_session_destinations', join.id, {
          mux_simulcast_target_id: target.id,
          status: 'active',
          last_error: null,
        });
      }
      results.push({ id: row.auth_data?.social_destination_id || row.id, status: 'active' });
    } catch (e: any) {
      console.error('Arm failed', e);
      await updateRow(admin, 'stream_destinations', row.id, { status: 'error' });
      if (join) {
        await updateRow(admin, 'live_session_destinations', join.id, {
          status: 'error',
          last_error: e.message,
        });
      }
      results.push({ id: row.auth_data?.social_destination_id || row.id, status: 'error', error: e.message });
    }
  }

  // YouTube recording rule: this arming switched destinations on for
  // the session — if YouTube is among the ones that actually went out
  // and a recording is running, the recording stops (YouTube keeps
  // its own copy). A YouTube row the picture choice kept off the air
  // never went out, so it does not stop anything.
  if (goingOutRows.some((r: any) => String(r.platform || '').toLowerCase() === 'youtube')) {
    await stopRecordingForYouTube(admin, session.id);
  }
  return results;
}

// Keep the session's stream_destinations runtime row in sync with a library
// destination's switch state (used by toggle_destination / sync actions).
async function syncRuntimeDestination(
  admin: Admin,
  sessionId: string,
  dest: any,
  enabled: boolean,
  encryptionKey: string,
) {
  const rows = await filterRows(admin, 'stream_destinations', { stream_session_id: sessionId });
  const existing = rows.find((r: any) => r.auth_data?.social_destination_id === dest.id);
  if (!enabled) {
    if (existing) await updateRow(admin, 'stream_destinations', existing.id, { is_active: false });
    return;
  }
  const rtmpUrl = await decryptSecret(dest.rtmp_url_encrypted, encryptionKey);
  const streamKey = dest.stream_key_encrypted ? await decryptSecret(dest.stream_key_encrypted, encryptionKey) : '';
  if (existing) {
    await updateRow(admin, 'stream_destinations', existing.id, {
      stream_url: rtmpUrl,
      stream_key: streamKey || null,
      platform: dest.platform,
      account_name: dest.display_name,
      is_active: true,
    });
  } else {
    await insertRow(admin, 'stream_destinations', {
      stream_session_id: sessionId,
      platform: dest.platform,
      stream_url: rtmpUrl,
      stream_key: streamKey || null,
      account_name: dest.display_name,
      is_active: true,
      status: 'pending',
      orientation: defaultOrientationForPlatform(dest.platform),
      auth_data: { social_destination_id: dest.id },
    });
  }
}

// --- YouTube recording rule: stop a running recording ---
// (Dec 5, Ocho's order — the same rule livekit-egress gates
// start_recording with and toggle-live-destination enforces on its
// switch: while a YouTube destination is on for a live, the app does
// not record that live into Supabase Storage, because YouTube keeps
// its own copy of the stream.) Every path in this function that turns
// a YouTube destination on for a session runs through here, so the
// two never run at the same time no matter which door YouTube came
// through.
export const RECORDING_STOPPED_FOR_YOUTUBE_NOTE =
  'The recording stopped because YouTube was turned on for this live. YouTube keeps its own copy of the stream, so the app does not record it into your storage.';

export async function stopRecordingForYouTube(admin: Admin, sessionId: string): Promise<boolean> {
  if (!sessionId) return false;
  const session = await getRow(admin, 'live_sessions', sessionId);
  const egressId = session?.recording_egress_id;
  if (!egressId) return false;
  const livekitUrl = Deno.env.get('LIVEKIT_URL');
  const apiKey = Deno.env.get('LIVEKIT_API_KEY');
  const apiSecret = Deno.env.get('LIVEKIT_API_SECRET');
  if (!livekitUrl || !apiKey || !apiSecret) return false;

  const { EgressClient } = await import('npm:livekit-server-sdk@2.6.0');
  const egressClient = new EgressClient(livekitUrl, apiKey, apiSecret);
  await egressClient.stopEgress(egressId);

  const recordings = await filterRows(admin, 'recordings', { egress_id: egressId });
  if (recordings[0]) {
    await updateRow(admin, 'recordings', recordings[0].id, { status: 'completed' });
  }
  await updateRow(admin, 'live_sessions', sessionId, {
    is_recording: false,
    recording_egress_id: null,
    last_error: RECORDING_STOPPED_FOR_YOUTUBE_NOTE,
  });
  return true;
}

// --- Main Handler ---
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_ANON_KEY')!,
      { global: { headers: { Authorization: req.headers.get('Authorization')! } } },
    );
    const admin = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    );

    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return Response.json({ ok: false, success: false, error: 'Unauthorized' }, { status: 401, headers: corsHeaders });
    const { data: profile } = await admin
      .from('profiles').select('*').eq('id', user.id).single();
    if (!profile) return Response.json({ ok: false, success: false, error: 'Unauthorized' }, { status: 401, headers: corsHeaders });

    const body = await req.json().catch(() => ({}));
    const { action, ...payload } = body;
    const encryptionKey = Deno.env.get('ENCRYPTION_KEY');
    if (!encryptionKey) return Response.json({ ok: false, success: false, error: 'Server misconfiguration: Missing Encryption Key' }, { status: 500, headers: corsHeaders });

    // 1. Create Live Session (Draft/Ready)
    if (action === 'create_session') {
      const { title, description, scheduledStartAt } = payload;

      let muxStream = null;
      let encryptedKey = null;
      let rtmpUrl = null;
      let playbackId = null;
      let finalTitle = title;

      try {
        muxStream = await createMuxLiveStream();
        const streamKey = muxStream.stream_key;
        encryptedKey = await encryptSecret(streamKey, encryptionKey);
        rtmpUrl = 'rtmps://global-live.mux.com:443/app';
        playbackId = muxStream.playback_ids?.[0]?.id;
      } catch (e) {
        console.error('Mux Creation Failed - Proceeding in Test Mode', e);
        finalTitle = `[TEST] ${title}`;
      }

      // NOTE: the original also wrote mux_stream_key_revealed: false — the
      // imported schema has no such column (see reveal_key / report).
      const session = await insertRow(admin, 'live_sessions', {
        title: finalTitle,
        description: muxStream ? description : `(Local Test Mode - Mux Failed) ${description || ''}`,
        scheduled_start_at: scheduledStartAt,
        created_by_user_id: profile.id,
        status: 'ready',
        mux_live_stream_id: muxStream?.id || null,
        mux_stream_key_encrypted: encryptedKey,
        mux_rtmp_ingest_url: rtmpUrl,
        mux_playback_id: playbackId,
      });

      return Response.json({ ok: true, success: true, ...session, data: session }, { headers: corsHeaders });
    }

    // 2. Start Live Session (Go Live)
    if (action === 'start_session') {
      const { sessionId } = payload;
      if (!sessionId) return Response.json({ ok: false, success: false, error: 'Missing sessionId' }, { status: 400, headers: corsHeaders });
      const session = await getRow(admin, 'live_sessions', sessionId);
      if (!session) return Response.json({ ok: false, success: false, error: 'Session not found' }, { status: 404, headers: corsHeaders });

      // Update status to live. active MUST flip in the same write:
      // get-active-live-stream keys off the boolean, so a row at
      // status 'live' with active=false is invisible to viewers even
      // while video flows (proven 2026-12-03, session 832c7ff7…:
      // the egress pushed real video to Mux while the app reported
      // "offline" for the entire broadcast). create_session leaves
      // active at its false default, so this write is the only place
      // the studio (Mux-native) path ever sets it.
      await updateRow(admin, 'live_sessions', sessionId, { status: 'live', active: true });

      // ✅ SYNC TO VIDEO ENTITY (Enable In-App Streaming)
      // This ensures the stream appears in the app without external connections
      let videoId = null;
      try {
        const playbackUrl = session.mux_playback_id
          ? `https://stream.mux.com/${session.mux_playback_id}.m3u8`
          : '';

        // Check if video already exists for this session
        const existingVideos = await filterRows(admin, 'videos', { live_session_id: sessionId });

        if (existingVideos.length > 0) {
          await updateRow(admin, 'videos', existingVideos[0].id, {
            is_live: true,
            active: true,
            embed_url: playbackUrl || existingVideos[0].embed_url,
          });
          videoId = existingVideos[0].id;
        } else if (playbackUrl) {
          const newVideo = await insertRow(admin, 'videos', {
            title: session.title,
            description: session.description,
            source_type: 'livestream',
            provider: 'custom',
            embed_url: playbackUrl,
            is_live: true,
            live_session_id: sessionId,
            access_level: 'free', // Or inherit from session settings if available
            category: 'Live Stream',
            active: true,
            featured: true,
            thumbnail: session.active_branding?.background_url || '',
          });
          videoId = newVideo.id;
        }
      } catch (err) {
        console.error('Failed to sync Video entity:', err);
      }

      // 1. Global Stream Notification (Banner) & HTML Emails
      const hostHeader = req.headers.get('host') || 'app.base44.com';
      const origin = req.headers.get('origin') || `https://${hostHeader}`;

      // Call shared notification logic
      await broadcastLiveNotification(admin, session, videoId, origin);

      // Automatically arm all enabled simulcast targets
      const results = await armSessionDestinations(admin, session, encryptionKey);

      return Response.json({ ok: true, success: true, simulcast_results: results }, { headers: corsHeaders });
    }

    // 3. End Live Session
    if (action === 'end_session') {
      const { sessionId } = payload;
      if (!sessionId) return Response.json({ ok: false, success: false, error: 'Missing sessionId' }, { status: 400, headers: corsHeaders });
      const session = await getRow(admin, 'live_sessions', sessionId);
      if (!session) return Response.json({ ok: false, success: false, error: 'Session not found' }, { status: 404, headers: corsHeaders });

      // Update status — and clear active in the same write, or the
      // ended row keeps matching the "current live session" lookup
      // (and the go_live supersede scan, which keys off active=true).
      await updateRow(admin, 'live_sessions', sessionId, { status: 'ended', active: false });

      // ✅ SYNC VIDEO ENTITY (Mark as ended)
      try {
        const videos = await filterRows(admin, 'videos', { live_session_id: sessionId });
        for (const v of videos) {
          await updateRow(admin, 'videos', v.id, {
            is_live: false,
            active: false, // Hide from live list
          });
        }
      } catch (e) {
        console.error('Failed to update Video entity status:', e);
      }

      // End all active notifications
      const activeNotifs = await filterRows(admin, 'stream_notifications', { is_live: true });
      for (const notif of activeNotifs) {
        // ideally filter by stream_url containing sessionId, but clearing all "live" notifications on end_session is safer cleanup
        await updateRow(admin, 'stream_notifications', notif.id, {
          is_live: false,
          ended_at: new Date().toISOString(),
        });
      }

      // Disable all simulcast targets (runtime rows first — they hold the
      // live Mux target ids in external_id). Each target lives on the Mux
      // stream matching its destination's feed: vertical targets are
      // deleted from the vertical stream, regular ones from the regular.
      // Rows carried by a shared send-out job (egress fan-out) hold no
      // Mux target — their output bookkeeping clears here instead; the
      // jobs themselves are stopped by the egress stop calls.
      const runtimeRows = await filterRows(admin, 'stream_destinations', { stream_session_id: sessionId });
      for (const row of runtimeRows) {
        const rowStreamId = orientationOfDestination(row) === 'vertical' ? session.mux_vertical_live_stream_id : session.mux_live_stream_id;
        if (row.external_id && rowStreamId) {
          try {
            await deleteMuxSimulcastTarget(rowStreamId, row.external_id);
          } catch (e) {
            console.warn('Delete target failed', e);
          }
        }
        if (row.external_id || row.egress_output_url || row.status === 'live') {
          await updateRow(admin, 'stream_destinations', row.id, {
            status: 'disabled',
            external_id: null,
            egress_output_url: null,
          });
        }
      }

      // Disable all simulcast targets (session↔destination joins, as original)
      const joins = await filterRows(admin, 'live_session_destinations', { live_session_id: sessionId, status: 'active' });
      for (const join of joins) {
        if (join.mux_simulcast_target_id && session.mux_live_stream_id) {
          try {
            await deleteMuxSimulcastTarget(session.mux_live_stream_id, join.mux_simulcast_target_id);
          } catch (e) {
            console.warn('Delete target failed', e);
          }
        }
        await updateRow(admin, 'live_session_destinations', join.id, {
          status: 'disabled',
          mux_simulcast_target_id: null,
        });
      }

      return Response.json({ ok: true, success: true }, { headers: corsHeaders });
    }

    // 3b. Get Connectors — which of the owner's own social accounts are
    // signed in (social_connectors). The studio's destination rows read
    // this to show "Connect YouTube" vs "Connected as <channel name>".
    // Tokens NEVER leave the server — only the account identity comes
    // back. (The table is service-role only, so this action is the
    // client's one window into it.)
    if (action === 'get_connectors') {
      const connectors = await filterRows(admin, 'social_connectors', { user_id: profile.id });
      return Response.json({
        ok: true,
        success: true,
        connectors: (connectors || []).map((c: any) => ({
          platform: c.platform,
          is_connected: c.is_connected === true,
          platform_user_id: c.platform_user_id || null,
          platform_user_name: c.platform_user_name || null,
          expires_at: c.expires_at || null,
        })),
      }, { headers: corsHeaders });
    }

    // 4. Save Destination — the owner's saved destination library
    // (social_destinations). The library is session-independent — a
    // destination can be saved before any live exists, and
    // materializeLibraryDestinations brings the switched-on ones
    // into every new session at go-live. A blank address/key on a
    // re-save KEEPS the stored secret (the studio's Manage dialog
    // never shows a saved key back — it is encrypted — so blank
    // boxes there mean "keep what is saved").
    //
    // Which row a save lands on (Dec 7 — two YouTube channels):
    // destinations are per-ROW, not per-platform. A save that names
    // its row (destinationId) updates exactly that row; a save
    // with createNew always inserts a new row (the studio's "Add
    // another YouTube channel"); a save with neither keeps the
    // original road — the first row for (owner, platform) — so
    // older callers behave exactly as they always have.
    if (action === 'save_destination') {
      const { platform, displayName, rtmpUrl, streamKey, enabled, destinationId, createNew } = payload;
      if (!platform) {
        return Response.json({ ok: false, success: false, error: 'Missing platform' }, { status: 400, headers: corsHeaders });
      }
      let existingDest = null;
      if (destinationId) {
        const named = await getRow(admin, 'social_destinations', destinationId);
        if (named && named.owner_user_id === profile.id) existingDest = named;
      }
      if (!existingDest && createNew !== true) {
        const existingRows = await filterRows(admin, 'social_destinations', {
          owner_user_id: profile.id,
          platform,
        });
        existingDest = existingRows[0];
      }
      if (existingDest) {
        const updates: Record<string, unknown> = {};
        if (displayName !== undefined) updates.display_name = displayName;
        if (rtmpUrl) updates.rtmp_url_encrypted = await encryptSecret(rtmpUrl, encryptionKey);
        if (streamKey) updates.stream_key_encrypted = await encryptSecret(streamKey, encryptionKey);
        if (typeof enabled === 'boolean') updates.is_enabled_default = enabled;
        const dest = await updateRow(admin, 'social_destinations', existingDest.id, updates);
        return Response.json({ ok: true, success: true, id: dest.id, updated: true }, { headers: corsHeaders });
      }
      const dest = await insertRow(admin, 'social_destinations', {
        owner_user_id: profile.id,
        platform,
        display_name: displayName,
        rtmp_url_encrypted: rtmpUrl ? await encryptSecret(rtmpUrl, encryptionKey) : null,
        stream_key_encrypted: streamKey ? await encryptSecret(streamKey, encryptionKey) : null,
        is_enabled_default: enabled === true,
      });
      return Response.json({ ok: true, success: true, id: dest.id }, { headers: corsHeaders });
    }

    // 4b. Get Destinations — the owner's saved destination library,
    // for the studio's destination rows. The secrets NEVER come back:
    // only which places are saved, their account names, whether each
    // has an address + key stored, and whether its switch is on.
    if (action === 'get_destinations') {
      const rows = await filterRows(admin, 'social_destinations', { owner_user_id: profile.id });
      return Response.json({
        ok: true,
        success: true,
        destinations: (rows || []).map((d: any) => ({
          id: d.id,
          platform: d.platform,
          display_name: d.display_name || null,
          is_enabled_default: d.is_enabled_default === true,
          has_stream_url: !!d.rtmp_url_encrypted,
          has_stream_key: !!d.stream_key_encrypted,
        })),
      }, { headers: corsHeaders });
    }

    // 5. Get Session Details
    if (action === 'get_session_details') {
      const { sessionId } = payload;
      if (!sessionId) return Response.json({ ok: false, success: false, error: 'Missing sessionId' }, { status: 400, headers: corsHeaders });
      const session = await getRow(admin, 'live_sessions', sessionId);
      if (!session) return Response.json({ ok: false, success: false, error: 'Session not found' }, { status: 404, headers: corsHeaders });

      const joins = await filterRows(admin, 'live_session_destinations', { live_session_id: sessionId });
      const allDestinations = await filterRows(admin, 'social_destinations', { owner_user_id: profile.id });
      const runtimeRows = await filterRows(admin, 'stream_destinations', { stream_session_id: sessionId });

      const destinations = allDestinations.map((d: any) => {
        const join = joins.find((j: any) => j.social_destination_id === d.id);
        const runtime = runtimeRows.find((r: any) => r.auth_data?.social_destination_id === d.id);
        return {
          ...d,
          rtmp_url_encrypted: undefined,
          stream_key_encrypted: undefined,
          is_enabled_for_session: join?.is_enabled_for_session || false,
          status: join?.status || 'pending',
          last_error: join?.last_error,
          join_id: join?.id,
          // Which feed this destination gets on the live (dual
          // layout): its runtime row's flipped choice when it has
          // one, else the platform default.
          orientation: runtime?.orientation || defaultOrientationForPlatform(d.platform),
        };
      });

      return Response.json({ ok: true, success: true, session, destinations }, { headers: corsHeaders });
    }

    // 6. Toggle Destination
    if (action === 'toggle_destination') {
      const { sessionId, destinationId, enabled } = payload;
      const joins = await filterRows(admin, 'live_session_destinations', {
        live_session_id: sessionId,
        social_destination_id: destinationId,
      });

      if (joins.length === 0) {
        await insertRow(admin, 'live_session_destinations', {
          live_session_id: sessionId,
          social_destination_id: destinationId,
          is_enabled_for_session: enabled,
          status: 'pending',
        });
      } else {
        await updateRow(admin, 'live_session_destinations', joins[0].id, {
          is_enabled_for_session: enabled,
        });
      }

      // Keep the runtime stream_destinations row in sync (the row start
      // arms from, and toggle-live-destination switches mid-stream).
      const dest = await getRow(admin, 'social_destinations', destinationId);
      let recordingStopped = false;
      if (dest) {
        await syncRuntimeDestination(admin, sessionId, dest, enabled === true, encryptionKey);
        // YouTube recording rule: turning YouTube on stops a running
        // recording (YouTube keeps its own copy) — when YouTube is
        // actually going out under the show's picture choice.
        if (enabled === true && String(dest.platform || '').toLowerCase() === 'youtube'
          && await youtubeGoesOut(admin, sessionId)) {
          recordingStopped = await stopRecordingForYouTube(admin, sessionId);
        }
      }
      return Response.json({ ok: true, success: true, recordingStopped }, { headers: corsHeaders });
    }

    // 7. Broadcast Notification (Manual Trigger)
    if (action === 'broadcast_notification') {
      const { sessionId } = payload;
      if (!sessionId) return Response.json({ ok: false, success: false, error: 'Missing sessionId' }, { status: 400, headers: corsHeaders });
      const session = await getRow(admin, 'live_sessions', sessionId);
      if (!session) return Response.json({ ok: false, success: false, error: 'Session not found' }, { status: 404, headers: corsHeaders });

      // Check if video exists to link
      const vids = await filterRows(admin, 'videos', { live_session_id: sessionId });
      const videoId = vids[0]?.id;

      const hostHeader = req.headers.get('host') || 'app.base44.com';
      const origin = req.headers.get('origin') || `https://${hostHeader}`;

      const result = await broadcastLiveNotification(admin, session, videoId, origin);
      return Response.json({ ok: result.success, success: result.success, ...result }, { headers: corsHeaders });
    }

    // 8. Reveal Key
    if (action === 'reveal_key') {
      const { sessionId } = payload;
      if (!sessionId) return Response.json({ ok: false, success: false, error: 'Missing sessionId' }, { status: 400, headers: corsHeaders });
      const session = await getRow(admin, 'live_sessions', sessionId);
      if (!session) return Response.json({ ok: false, success: false, error: 'Session not found' }, { status: 404, headers: corsHeaders });
      if (session.created_by_user_id !== profile.id) return Response.json({ ok: false, success: false, error: 'Forbidden' }, { status: 403, headers: corsHeaders });
      // NOTE: the original's one-time reveal guard ("Key already revealed",
      // 410) relied on a mux_stream_key_revealed column that does not exist
      // in the imported schema, so it cannot be enforced here — see report.

      const key = await decryptSecret(session.mux_stream_key_encrypted, encryptionKey);
      return Response.json({ ok: true, success: true, stream_key: key }, { headers: corsHeaders });
    }

    // 9. Sync Social Destination (Fetch RTMP URL from platform)
    if (action === 'sync_social_destination') {
      const { platform, sessionId } = payload;

      // Find connector
      const connectors = await filterRows(admin, 'social_connectors', {
        user_id: profile.id,
        platform: platform,
        is_connected: true,
      });

      if (connectors.length === 0) {
        return Response.json({ ok: false, success: false, error: `No connected ${platform} account found` }, { status: 404, headers: corsHeaders });
      }

      const connector = connectors[0];
      let rtmpUrl = null;
      let streamKey = null; // Some platforms like FB return combined rtmp_url, others separate

      // Decrypt Access Token
      const accessToken = await decryptSecret(connector.access_token_encrypted, encryptionKey);
      if (!accessToken) throw new Error('Failed to decrypt access token');

      if (platform === 'youtube') {
        // Feed material ONLY — never a broadcast (Dec 17 fix). The
        // old sync took the FIRST upcoming broadcast on the account
        // and stored its bound stream's key: on the podcast account
        // that broadcast is a stale scheduled stream from July 5,
        // 2026 that sits at "Waiting" forever, so the Dec 16 live
        // poured into a broadcast that never opened and no public
        // live existed. A destination stores only its ingest (the
        // reusable stream, whose address + key do not die); the
        // broadcast that receives the feed is created fresh at
        // go-live, bound to this stream, with auto-start on (see
        // refreshDestinationFeedAtStart). Here the channel's first
        // stream is reused, or one is created when it has none.
        const ingests = await listYoutubeIngests(accessToken);
        const ingest = ingests[0] || await createYoutubeIngest(accessToken, `${connector.platform_user_name || 'Pintap'} — studio stream`);
        rtmpUrl = ingest.rtmpUrl;
        streamKey = ingest.streamKey;
      } else if (platform === 'facebook') {
        // Create a live video to get RTMP. NOTE (Dec 17): this
        // connect-time video's address is a PLACEHOLDER only — a
        // Facebook live video's stream address dies with that one
        // broadcast, so it must never be the address a live publishes
        // to. Go-live mints a fresh live video for the session and
        // rewrites the runtime row (refreshDestinationFeedAtStart);
        // this mint gives the destination a complete shape (and a
        // current address) from the moment it connects.
        const minted = await mintFacebookLiveVideo(accessToken, 'Live Stream', 'Live Stream via Base44');
        rtmpUrl = minted.rtmpUrl;
        streamKey = minted.streamKey;
      } else if (platform === 'twitch') {
        // The ingest address is Twitch's standard one; the key is
        // the only secret, and it is fetched from Twitch's API on
        // EVERY sync (fetchTwitchStreamKey) — a sync never stores a
        // remembered key, so re-syncing always heals a reset key.
        // Go-live re-fetches it once more (refreshDestinationFeedAtStart).
        rtmpUrl = 'rtmp://live.twitch.tv/app';
        streamKey = await fetchTwitchStreamKey(accessToken, connector.platform_user_id);
      } else if (platform === 'tiktok') {
        // TikTok's sign-in does not hand out live stream keys — TikTok
        // shows the key inside its own live screens (the TikTok app's
        // "Go LIVE" flow / LIVE Studio) and nowhere else. Say so plainly
        // instead of pretending the sync can fetch it: the account stays
        // signed in, and the key is pasted once under Manage.
        return Response.json({
          ok: false,
          success: false,
          error: 'TikTok does not hand its stream key to other apps. Open TikTok, start the "Go LIVE" steps there to see your stream key, and paste it once under Manage — the studio remembers it from then on.',
        }, { status: 400, headers: corsHeaders });
      }

      if (!rtmpUrl) {
        return Response.json({ ok: false, success: false, error: 'Could not retrieve RTMP details' }, { status: 500, headers: corsHeaders });
      }

      // Encrypt
      const encRtmp = await encryptSecret(rtmpUrl, encryptionKey);
      const encKey = streamKey ? await encryptSecret(streamKey, encryptionKey) : null;

      // Create/Update SocialDestination
      const existingDest = await filterRows(admin, 'social_destinations', {
        owner_user_id: profile.id,
        platform: platform,
      });

      // The row wears the account's real name (from the sign-in) so the
      // studio can say "Connected as <channel name>".
      const displayName = connector.platform_user_name || `${platform} (Auto)`;

      let destId;
      let destRow;
      if (existingDest.length > 0) {
        destId = existingDest[0].id;
        destRow = await updateRow(admin, 'social_destinations', destId, {
          rtmp_url_encrypted: encRtmp,
          stream_key_encrypted: encKey,
          display_name: displayName,
          is_enabled_default: true,
        });
      } else {
        destRow = await insertRow(admin, 'social_destinations', {
          owner_user_id: profile.id,
          platform: platform,
          display_name: displayName,
          rtmp_url_encrypted: encRtmp,
          stream_key_encrypted: encKey,
          is_enabled_default: true,
        });
        destId = destRow.id;
      }

      // Link to Session
      const joins = await filterRows(admin, 'live_session_destinations', {
        live_session_id: sessionId,
        social_destination_id: destId,
      });

      if (joins.length === 0) {
        await insertRow(admin, 'live_session_destinations', {
          live_session_id: sessionId,
          social_destination_id: destId,
          is_enabled_for_session: true,
          status: 'pending',
        });
      } else {
        await updateRow(admin, 'live_session_destinations', joins[0].id, {
          is_enabled_for_session: true,
        });
      }

      // Keep the runtime stream_destinations row in sync for this session.
      let recordingStopped = false;
      if (sessionId) {
        await syncRuntimeDestination(admin, sessionId, destRow, true, encryptionKey);
        // YouTube recording rule: this sync just turned YouTube on
        // for the session — a running recording stops (YouTube keeps
        // its own copy), when YouTube is actually going out under
        // the show's picture choice.
        if (platform === 'youtube' && await youtubeGoesOut(admin, sessionId)) {
          recordingStopped = await stopRecordingForYouTube(admin, sessionId);
        }
      }

      return Response.json({ ok: true, success: true, rtmp_url: rtmpUrl, recordingStopped }, { headers: corsHeaders });
    }

    // 10. Go Live — MERGED from startLiveStream (admin quick go-live:
    // create + start in one call, LiveKit host token, arm destinations).
    if (action === 'go_live') {
      if (profile.role !== 'admin') {
        return Response.json({ ok: false, error: 'Admin access required' }, { status: 403, headers: corsHeaders });
      }

      const title = payload?.title || `Live Stream ${new Date().toLocaleDateString('en-US')}`;
      const description = payload?.description || 'Live now on Pintap';
      const posterImage = payload?.poster_image || payload?.thumbnail_url || '';

      // Idempotency (go-live self-kill fix, 2026-12-03 — see
      // GOLIVE_DEATH_DEC3.md): a second go_live from the same host
      // while his session is still starting/live must NOT supersede
      // it. On 2026-12-03 a duplicate invocation (a second studio
      // surface, or the same tab after the version-refresh banner
      // reloaded it) ended the session the first call had just
      // created, then died itself — leaving the host with zero live
      // sessions. If this host already has an active starting/live
      // session created within the last few minutes, return THAT
      // session (same payload shape, fresh host token) untouched.
      const IDEMPOTENCY_WINDOW_MS = 5 * 60 * 1000;
      const ownActive = await filterRows(admin, 'live_sessions', { active: true }, '-started_at', 5);
      const existingOwn = ownActive.find((s: any) => {
        if (s.host_user_id !== profile.id && s.created_by_user_id !== profile.id) return false;
        if (!['starting', 'live', 'active'].includes(String(s.status || '').toLowerCase())) return false;
        const startedMs = Date.parse(s.started_at || s.created_date || '');
        return Number.isFinite(startedMs) && (Date.now() - startedMs) < IDEMPOTENCY_WINDOW_MS;
      });
      if (existingOwn) {
        const { hostToken, liveKitUrl } = await mintHostToken(profile, existingOwn.room_name);
        // Dual layout: report the vertical feed on the idempotent
        // return too — the studio's start flow runs off this response,
        // and a re-entered go-live still has to start the vertical
        // bridge when this session has one set up. (The egress start
        // itself is idempotent: a bridge already running is reported,
        // never doubled.)
        const ownDestinations = await filterRows(admin, 'stream_destinations', { stream_session_id: existingOwn.id, is_active: true }, '-updated_date', 50);
        // The running show's picture choice, as stored on it when it
        // went live (or followed from its places, for a show that
        // predates the choice): the re-entered start flow must run
        // the same pictures the show is already sending.
        const ownChoice = resolvePictureChoice(existingOwn.picture_choice, ownDestinations);
        const ownHasVertical = ownDestinations.some((d: any) => orientationOfDestination(d) === 'vertical' && d.stream_url && d.stream_key && destinationGoesOut(ownChoice, d));
        return Response.json({
          ok: true,
          sessionId: existingOwn.id,
          roomName: existingOwn.room_name,
          viewerRoute: `/VideoPlayer?sid=${existingOwn.id}`,
          hostToken,
          liveKitUrl,
          playbackId: existingOwn.mux_playback_id || null,
          pictureChoice: ownChoice,
          landscapeFeed: choiceSendsLandscape(ownChoice),
          verticalFeed: ownHasVertical && !!existingOwn.mux_vertical_live_stream_id,
          verticalPlaybackId: existingOwn.mux_vertical_playback_id || null,
          isLive: true,
          idempotent: true,
          notification: { queued: true },
          simulcastResults: [],
        }, { headers: corsHeaders });
      }

      // ORDER IS THE FIX (same report). The old go_live ran the
      // supersede loop FIRST and created the Mux stream afterwards,
      // unguarded: a Mux error after the supersede left the host with
      // zero sessions and no rollback. The order below is:
      //   Mux create → session insert → promote → supersede.
      // A failure anywhere before the insert leaves every existing
      // live session exactly as it was.
      //
      // Step 1 — create the new Mux live stream FIRST, with the same
      // try/catch fallback create_session uses: a Mux failure falls
      // back to test mode ([TEST] title, no Mux ids) instead of
      // throwing out of the handler.
      let muxStream = null;
      let muxPlaybackId = null;
      let finalTitle = title;
      let finalDescription = description;
      try {
        muxStream = await createMuxLiveStream({ reconnect_window: 120 });
        muxPlaybackId = muxStream?.playback_ids?.[0]?.id || null;
      } catch (e) {
        console.error('Mux Creation Failed - Proceeding in Test Mode', e);
        finalTitle = `[TEST] ${title}`;
        finalDescription = `(Local Test Mode - Mux Failed) ${description || ''}`;
      }

      // Step 2 — insert the new session.
      // NOTE: startLiveStream stored the Mux stream key in
      // mux_stream_key_encrypted as PLAINTEXT. The port encrypts it like
      // create_session does — see report.
      const session = await insertRow(admin, 'live_sessions', {
        title: finalTitle,
        description: finalDescription,
        created_by_user_id: profile.id,
        host_user_id: profile.id,
        room_name: `live_${crypto.randomUUID()}`,
        status: 'starting',
        active: true,
        started_at: new Date().toISOString(),
        poster_image: posterImage,
        thumbnail_url: posterImage,
        allow_guest_requests: true,
        waiting_room_enabled: true,
        donations_enabled: true,
        access_type: payload?.access_type || 'free',
        layout_mode: payload?.layout_mode || 'grid',
        active_branding: payload?.active_branding || {},
        notification_settings: {
          custom_message: payload?.custom_message || '',
          send_push: true,
          send_email: true,
        },
        email_watch_url: payload?.email_watch_url || '/VideoPlayer',
        // The studio's picture pick, when it sent one. The resolved
        // choice (his pick, or the follow-the-places default when he
        // never picked) is written onto the row after the places are
        // materialized below, so the row always ends up saying which
        // pictures this show sends.
        picture_choice: normalizePictureChoice(payload?.picture_choice),
        mux_live_stream_id: muxStream?.id || null,
        mux_rtmp_ingest_url: muxStream?.rtmp_url || 'rtmps://global-live.mux.com:443/app',
        mux_stream_key_encrypted: muxStream?.stream_key ? await encryptSecret(muxStream.stream_key, encryptionKey) : null,
        mux_playback_id: muxPlaybackId,
      });

      await insertRow(admin, 'stream_participants', {
        livestream_session_id: session.id,
        user_id: profile.id,
        display_name: profile.full_name || 'Host',
        role: 'host',
        current_state: 'on_stage',
        joined_at: new Date().toISOString(),
        last_seen_at: new Date().toISOString(),
        livekit_identity: `host_${profile.id}`,
        can_chat: true,
        can_react: true,
        can_tip: true,
      });

      const { hostToken, liveKitUrl } = await mintHostToken(profile, session.room_name);

      // Step 3 — promote the new session to live.
      // startLiveStream wrote status 'active' here; the rebuild's canonical
      // live status is 'live' (the boolean active=true is set as well) — see
      // report.
      await updateRow(admin, 'live_sessions', session.id, {
        status: 'live',
        active: true,
        email_watch_url: `/VideoPlayer?sid=${session.id}`,
      });

      // Step 4 — supersede any OTHER live sessions (from
      // startLiveStream), only now that the new session exists and is
      // live. The status match is case-insensitive: a session stranded
      // at uppercase 'LIVE' by the old egress writer slipped past this
      // filter on 2026-12-02, so a second Go Live press left TWO
      // active rows and the site banner kept pointing at the dead
      // first one. A superseded session is closed completely — row
      // terminal, its egress stopped best-effort, and its "we are
      // live" notification cleared so nothing links to it. The new
      // session itself is excluded by id: it matches this scan (it is
      // active and live) and must never supersede itself.
      const existingLive = await filterRows(admin, 'live_sessions', { active: true }, '-started_at', 5);
      for (const item of existingLive.filter((s: any) => s.id !== session.id && ['starting', 'live', 'active'].includes(String(s.status || '').toLowerCase()))) {
        // Stop BOTH bridges (dual layout): the regular egress and the
        // vertical one — a superseded session must not keep either
        // running (each holds one of the project's egress slots).
        for (const staleEgressId of [item.livekit_egress_id, item.vertical_egress_id]) {
          if (!staleEgressId) continue;
          try {
            const { EgressClient } = await import('npm:livekit-server-sdk@2.6.0');
            const egressClient = new EgressClient(
              Deno.env.get('LIVEKIT_URL')!,
              Deno.env.get('LIVEKIT_API_KEY')!,
              Deno.env.get('LIVEKIT_API_SECRET')!,
            );
            await egressClient.stopEgress(staleEgressId);
          } catch (egressError) {
            console.error('go_live supersede: stop egress failed', egressError);
          }
        }
        await updateRow(admin, 'live_sessions', item.id, {
          active: false,
          status: 'ended',
          ended_at: new Date().toISOString(),
          livekit_egress_id: null,
          vertical_egress_id: null,
          is_recording: false,
          recording_egress_id: null,
        });
        const staleNotifications = await filterRows(admin, 'stream_notifications', { is_live: true }, '-updated_date', 100);
        for (const sn of staleNotifications) {
          if ((sn.stream_url || '').includes(item.id)) {
            await updateRow(admin, 'stream_notifications', sn.id, { is_live: false, ended_at: new Date().toISOString() });
          }
        }
      }

      // Bring this session's runtime rows up to date with the owner's
      // saved destination library first: destinations he saved in the
      // studio — before this session existed — with their switch on
      // join this live automatically. (Without this, go_live could
      // only ever arm runtime rows keyed to a session id that was
      // created seconds earlier, so a prepared destination could
      // never be among them.)
      await materializeLibraryDestinations(admin, session, encryptionKey);

      // Arm this session's switched-on runtime destinations.
      const destinations = await filterRows(admin, 'stream_destinations', { stream_session_id: session.id, is_active: true }, '-updated_date', 50);
      const connectedDestinations = destinations.filter((item: any) => item.stream_url && item.stream_key);
      const simulcastResults: any[] = [];

      // The show's picture choice, resolved now that the places are
      // known: the studio's pick when it sent one, the
      // follow-the-places default otherwise. It is written onto the
      // session row — the toggle function, the bridges and the watch
      // side all read it from there — and it rules the arming below:
      // a place whose picture is not in the choice does not go out.
      const pictureChoice = resolvePictureChoice(payload?.picture_choice, connectedDestinations);
      await updateRow(admin, 'live_sessions', session.id, { picture_choice: pictureChoice });
      const goingOutDestinations = connectedDestinations.filter((d: any) => destinationGoesOut(pictureChoice, d));
      for (const destination of connectedDestinations) {
        if (destinationGoesOut(pictureChoice, destination)) continue;
        simulcastResults.push({
          destinationId: destination.id,
          platform: destination.platform,
          status: 0,
          success: false,
          skipped: true,
          error: pictureChoiceSkipNote(pictureChoice, destination),
        });
      }

      // Dual layout: a connected destination on the vertical feed
      // needs the session's second Mux stream to exist before its
      // target can be created on it. The studio reads `verticalFeed`
      // from this response and starts the vertical bridge to match.
      const hasVerticalDestination = goingOutDestinations.some((d: any) => orientationOfDestination(d) === 'vertical');
      if (hasVerticalDestination) {
        await ensureVerticalMuxStream(admin, session, encryptionKey);
      }

      // EGRESS FAN-OUT (Dec 6): go-live no longer hooks each place up
      // as a Mux simulcast target. The shared send-out job for the
      // place's picture (livekit-egress start_stream /
      // start_vertical_stream, which the studio starts right after
      // this answers) carries every going-out place as one of its
      // own outputs, so the arming here is the promise, not the
      // hookup: each going-out place is reported armed in the same
      // result shape as before, its row stays pending, and the
      // bridge start marks it live with the address the job holds
      // for it. A place that cannot be carried (the studio holds no
      // address or no key for it) never reaches this list — it is
      // filtered out of connectedDestinations above, as before.
      // (The Mux-native start_session path keeps its simulcast
      // targets — it has no send-out job for a place to ride.)
      for (const destination of goingOutDestinations) {
        simulcastResults.push({
          destinationId: destination.id,
          platform: destination.platform,
          status: 200,
          success: true,
        });
      }

      console.log('Mux playbackId on go live:', session.mux_playback_id || null);

      return Response.json({
        ok: true,
        sessionId: session.id,
        roomName: session.room_name,
        viewerRoute: `/VideoPlayer?sid=${session.id}`,
        hostToken,
        liveKitUrl,
        playbackId: session.mux_playback_id || null,
        // The show's picture choice as resolved here: the studio
        // starts the wide bridge only when landscapeFeed is true, so
        // a vertical-only show never sends the wide picture.
        pictureChoice,
        landscapeFeed: choiceSendsLandscape(pictureChoice),
        // Dual layout: true when a destination on this live takes the
        // vertical feed and its Mux stream exists — the studio starts
        // the vertical bridge (livekitEgress start_vertical_stream)
        // when it sees this.
        verticalFeed: hasVerticalDestination && !!session.mux_vertical_live_stream_id,
        verticalPlaybackId: session.mux_vertical_playback_id || null,
        isLive: true,
        notification: { queued: true },
        simulcastResults,
      }, { headers: corsHeaders });
    }

    return Response.json({ ok: false, success: false, error: 'Invalid action' }, { status: 400, headers: corsHeaders });
  } catch (error: any) {
    console.error('LiveStreamClient Error:', error);
    return Response.json({ ok: false, success: false, error: error.message }, { status: 500, headers: corsHeaders });
  }
});
