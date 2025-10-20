// app/api/contact/route.ts
import { NextResponse } from "next/server";
import { Resend } from "resend";
import { google } from "googleapis";
import { z } from "zod";

export const runtime = "nodejs";

// -------------------- Validación --------------------
const Schema = z.object({
  nombre: z.string().trim().min(2, "Ingresa tu nombre (mín. 2 caracteres)"),
  empresa: z.string().trim().optional().nullable(),
  email: z.string().trim().email("Correo inválido"),
  telefono: z.string().trim().optional().nullable(),
  detalle: z
    .string()
    .trim()
    .min(5, "Cuéntanos un poco más sobre tu necesidad (mín. 5 caracteres)"),
  website: z.string().optional().nullable(),        // honeypot
  recaptchaToken: z.string().optional().nullable(), // reCAPTCHA v3 opcional
});

// -------------------- Resend (lazy) --------------------
let _resend: Resend | null = null;
function getResend() {
  const key = process.env.RESEND_API_KEY;
  if (!key) throw new Error("RESEND_API_KEY no configurada");
  if (!_resend) _resend = new Resend(key);
  return _resend;
}

// -------------------- Google Sheets --------------------
function getJwtClient() {
  const clientEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  let privateKey = process.env.GOOGLE_PRIVATE_KEY;

  if (!clientEmail || !privateKey) {
    throw new Error("Credenciales de Google no configuradas (GOOGLE_SERVICE_ACCOUNT_EMAIL / GOOGLE_PRIVATE_KEY).");
  }
  // La key suele venir con \n escapados en env
  privateKey = privateKey.replace(/\\n/g, "\n");

  return new google.auth.JWT({
    email: clientEmail,
    key: privateKey,
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
}

async function ensureHeaders() {
  const sheetsId = process.env.GOOGLE_SHEETS_ID;
  if (!sheetsId) throw new Error("GOOGLE_SHEETS_ID no configurado.");
  const auth = getJwtClient();
  const sheets = google.sheets({ version: "v4", auth });

  const read = await sheets.spreadsheets.values.get({
    spreadsheetId: sheetsId,
    range: "Leads!A1:H1",
  });

  const hasHeaders =
    Array.isArray(read.data.values) &&
    read.data.values.length > 0 &&
    read.data.values[0].some((v) => (v ?? "").toString().trim() !== "");

  if (hasHeaders) return;

  const headers = ["timestamp","nombre","empresa","email","telefono","detalle","fuente","userAgent"];

  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetsId,
    range: "Leads!A1:H1",
    valueInputOption: "RAW",
    requestBody: { values: [headers] },
  });
}

async function appendLeadToSheet(values: any[]) {
  const sheetsId = process.env.GOOGLE_SHEETS_ID;
  if (!sheetsId) throw new Error("GOOGLE_SHEETS_ID no configurado.");
  const auth = getJwtClient();
  const sheets = google.sheets({ version: "v4", auth });

  await ensureHeaders();

  return sheets.spreadsheets.values.append({
    spreadsheetId: sheetsId,
    range: "Leads!A1",
    valueInputOption: "USER_ENTERED",
    requestBody: { values: [values] },
  });
}

// -------------------- reCAPTCHA v3 (opcional) --------------------
async function verifyRecaptcha(token?: string | null) {
  const secret = process.env.RECAPTCHA_SECRET;
  const minScore = Number(process.env.RECAPTCHA_MIN_SCORE ?? "0.5");
  if (!secret) return { ok: true, score: null, reason: "no-secret" }; // si no hay secret, no se valida
  if (!token)  return { ok: false, score: null, reason: "no-token" };

  try {
    const body = new URLSearchParams({ secret, response: token });
    const res = await fetch("https://www.google.com/recaptcha/api/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    const json = await res.json();
    const score = typeof json.score === "number" ? json.score : null;
    const ok = Boolean(json.success) && (score === null || score >= minScore);
    return { ok, score, reason: ok ? "ok" : "low-score" };
  } catch {
    return { ok: false, score: null, reason: "error" };
  }
}

// -------------------- Handler --------------------
export async function POST(req: Request) {
  try {
    const json = await req.json();
    const data = Schema.parse(json);

    // Honeypot: si viene website, ignoramos silenciosamente
    if (data.website) {
      return NextResponse.json({ ok: true, message: "ok" });
    }

    // reCAPTCHA (opcional)
    const recaptcha = await verifyRecaptcha(data.recaptchaToken ?? null);
    if (!recaptcha.ok) {
      console.warn("reCAPTCHA failed:", recaptcha);
      return NextResponse.json(
        {
          ok: false,
          message: recaptcha.reason === "low-score"
            ? "Verificación reCAPTCHA falló (score bajo)."
            : "Verificación reCAPTCHA falló.",
        },
        { status: 400 }
      );
    }

    // --------- Envío interno (a CONTACT_TO) ---------
    const FROM = (process.env.CONTACT_FROM || "PrinTera <onboarding@resend.dev>").trim();
    const TO = process.env.CONTACT_TO?.trim();
    if (!TO) {
      return NextResponse.json(
        { ok: false, message: "CONTACT_TO no configurado" },
        { status: 500 }
      );
    }

    const text = [
      "Nuevo lead de la landing",
      `Nombre: ${data.nombre}`,
      `Empresa: ${data.empresa ?? "-"}`,
      `Email: ${data.email}`,
      `Teléfono: ${data.telefono ?? "-"}`,
      `Detalle: ${data.detalle}`,
    ].join("\n");

    const resend = getResend();
    const internalResp = await resend.emails.send({
      from: FROM,           // usa dominio verificado en Resend en producción
      to: [TO],
      replyTo: data.email,
      subject: "Nuevo lead - PrinTera",
      text,
    });

    if ((internalResp as any)?.error) {
      return NextResponse.json(
        { ok: false, message: (internalResp as any).error?.message || "Resend error" },
        { status: 500 }
      );
    }

    // --------- Autoresponder HTML al cliente ---------
    let autoresponderSent = false;

    try {
      const siteUrl =
        process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/$/, "") ||
        "https://fotocopiadoras.com.co";
      const brand = { red: "#e11d48", blue: "#1d4ed8", dark: "#0f172a", text: "#334155", border: "#e5e7eb" };

      const nombre = data.nombre;
      const empresa = data.empresa ?? "-";
      const telefono = data.telefono ?? "-";
      const detalle = data.detalle;

      const waHref = `https://wa.me/573103237367?text=${encodeURIComponent(
        `Hola, soy ${nombre}${empresa && empresa !== "-" ? ` de ${empresa}` : ""}. Envié una solicitud desde la web. Tel: ${telefono}. Detalle: ${detalle}`
      )}`;

      // Cambia esto si tienes un logo específico en /public/images/logo.png
      const logoUrl = `${siteUrl}/og/og-default.jpg`;
      const html = `
      <!doctype html>
      <html lang="es">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width" />
        <title>Hemos recibido tu solicitud — PrinTera</title>
        <style>
          @media (max-width: 600px) {
            .container { width: 100% !important; }
            .px { padding-left: 16px !important; padding-right: 16px !important; }
          }
          .btn:hover { filter: brightness(0.95); }
          a { color: ${brand.blue}; text-decoration: none; }
        </style>
      </head>
      <body style="margin:0; background:#f8fafc; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,'Helvetica Neue',sans-serif; color:${brand.text};">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f8fafc; padding:24px 0;">
          <tr>
            <td align="center">
              <table role="presentation" width="600" class="container" cellspacing="0" cellpadding="0" style="width:600px; max-width:600px; background:#ffffff; border:1px solid ${brand.border}; border-radius:16px; overflow:hidden;">
                <!-- Header -->
                <tr>
                  <td class="px" style="padding:24px 28px; border-bottom:1px solid ${brand.border};">
                    <table width="100%" role="presentation" cellspacing="0" cellpadding="0">
                      <tr>
                        <td valign="middle">
                          <div style="font-size:20px; font-weight:700; color:${brand.dark}; line-height:1;">
                            <span style="color:${brand.red};">Prin</span><span style="color:${brand.blue};">Tera</span>
                          </div>
                          <div style="font-size:12px; color:#64748b; margin-top:4px;">Impresión tercerizada sin complicaciones</div>
                        </td>
                        <td valign="middle" align="right">
                          <img src="${logoUrl}" width="48" height="48" alt="PrinTera" style="display:block; border-radius:8px; object-fit:cover;" />
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
      
                <!-- Body -->
                <tr>
                  <td class="px" style="padding:24px 28px;">
                    <h1 style="margin:0 0 10px; font-size:22px; color:${brand.dark};">¡Gracias, ${nombre}!</h1>
                    <p style="margin:0 0 12px; font-size:14px; line-height:1.6;">
                      Hemos recibido tu solicitud y un asesor te contactará muy pronto.
                    </p>
      
                    <table role="presentation" cellspacing="0" cellpadding="0" style="width:100%; margin:18px 0; border:1px solid ${brand.border}; border-radius:12px;">
                      <tr>
                        <td style="padding:14px 16px;">
                          <div style="font-size:13px; color:#0f172a; font-weight:600; margin-bottom:8px;">Resumen de tu solicitud</div>
                          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="font-size:13px; color:#334155;">
                            <tr>
                              <td style="padding:6px 0; width:120px; color:#64748b;">Empresa</td>
                              <td style="padding:6px 0;">${empresa}</td>
                            </tr>
                            <tr>
                              <td style="padding:6px 0; width:120px; color:#64748b;">Teléfono</td>
                              <td style="padding:6px 0;">${telefono}</td>
                            </tr>
                            <tr>
                              <td style="padding:6px 0; width:120px; color:#64748b;">Detalle</td>
                              <td style="padding:6px 0;">${detalle}</td>
                            </tr>
                          </table>
                        </td>
                      </tr>
                    </table>
      
                    <!-- CTA WhatsApp -->
                    <table role="presentation" cellspacing="0" cellpadding="0" style="margin: 8px 0 22px;">
                      <tr>
                        <td>
                          <a href="${waHref}" class="btn" target="_blank" rel="noopener noreferrer"
                            style="display:inline-block; background:#22c55e; color:#ffffff; font-weight:600; padding:12px 18px; border-radius:10px;">
                            Hablar por WhatsApp
                          </a>
                        </td>
                      </tr>
                    </table>
      
                    <p style="margin:0; font-size:13px; color:#64748b;">
                      Si necesitas agregar información, responde a este correo y te asistiremos.
                    </p>
                  </td>
                </tr>
      
                <!-- Footer -->
                <tr>
                  <td class="px" style="padding:16px 28px; border-top:1px solid ${brand.border}; background:#fafafa; font-size:12px; color:#64748b;">
                    <div style="margin-bottom:6px;">
                      <strong style="color:${brand.dark};">
                        <span style="color:${brand.red};">Prin</span><span style="color:${brand.blue};">Tera</span>
                      </strong>
                      — Fotocopiadoras &amp; Impresoras en arriendo
                    </div>
      
                    <div style="margin-bottom:2px;">
                      Sitio:
                      <a href="${siteUrl}" target="_blank" rel="noopener noreferrer">
                        ${siteUrl.replace(/^https?:\/\//, "")}
                      </a>
                    </div>
      
                    <div>
                      WhatsApp:
                      <a href="https://wa.me/573103237367" target="_blank" rel="noopener noreferrer">
                        +57 310 323 7367
                      </a>
                    </div>
                  </td>
                </tr>
              </table>
      
              <!-- Legal -->
              <div style="max-width:600px; font-size:11px; color:#94a3b8; margin-top:12px; text-align:center;">
                Recibiste este mensaje porque solicitaste información en nuestro sitio.
              </div>
            </td>
          </tr>
        </table>
      </body>
      </html>
      `;