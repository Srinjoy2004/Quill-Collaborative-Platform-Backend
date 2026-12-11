'use strict'

const nodemailer = require('nodemailer')

const { env } = require('../config/env')
const { logger } = require('../utils/logger')

const ROLE_LABELS = {
  editor: 'an editor',
  commenter: 'a commenter',
  viewer: 'a viewer',
}

let cachedTransport

function smtpConfigured() {
  return Boolean(env.SMTP_HOST)
}

/**
 * The SMTP transport is built once and reused. With no `SMTP_HOST` the mailer
 * falls back to the console so development and tests need no credentials.
 */
function getTransport() {
  if (!smtpConfigured()) return null
  if (cachedTransport !== undefined) return cachedTransport

  const auth =
    env.SMTP_USER && env.SMTP_PASS
      ? { user: env.SMTP_USER, pass: env.SMTP_PASS }
      : undefined

  cachedTransport = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_SECURE || env.SMTP_PORT === 465,
    auth,
    connectionTimeout: 8_000,
    greetingTimeout: 8_000,
    socketTimeout: 15_000,
  })

  return cachedTransport
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function buildInviteContent({ to, inviterName, documentTitle, role, inviteUrl }) {
  const roleLabel = ROLE_LABELS[role] ?? `a ${role}`
  const subject = `${inviterName} invited you to "${documentTitle}" on Quill`

  const text = [
    `${inviterName} invited you to collaborate on "${documentTitle}" as ${roleLabel}.`,
    '',
    `Open the document: ${inviteUrl}`,
    `Sign in or register with ${to} — the invitation is applied automatically.`,
    '',
    'If you were not expecting this invitation you can ignore this email.',
  ].join('\n')

  const html = `
    <div style="font-family:system-ui,-apple-system,'Segoe UI',sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#0f172a">
      <h1 style="font-size:20px;margin:0 0 12px">You have been invited to Quill</h1>
      <p style="margin:0 0 8px;line-height:1.5">
        <strong>${escapeHtml(inviterName)}</strong> invited you to collaborate on
        <strong>${escapeHtml(documentTitle)}</strong> as ${escapeHtml(roleLabel)}.
      </p>
      <p style="margin:20px 0">
        <a href="${escapeHtml(inviteUrl)}"
           style="display:inline-block;background:#2563eb;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">
          Open document
        </a>
      </p>
      <p style="margin:0;font-size:13px;color:#475569;line-height:1.5">
        Sign in or register with <strong>${escapeHtml(to)}</strong> and the invitation
        is applied automatically.
      </p>
      <p style="margin:16px 0 0;font-size:12px;color:#94a3b8">
        If you were not expecting this invitation you can ignore this email.
      </p>
    </div>
  `.trim()

  return { subject, text, html }
}

/**
 * Sends an invitation email. Never throws: delivery problems are reported to
 * the caller (and logged) so the invitation itself stays valid.
 *
 * @param {{ to: string, inviterName: string, documentTitle: string,
 *           role: string, inviteUrl: string }} input
 * @returns {Promise<{ ok: boolean, transport: 'smtp' | 'console', error?: string }>}
 */
async function sendDocumentInviteEmail(input) {
  const { subject, text, html } = buildInviteContent(input)
  const transport = getTransport()

  if (!transport) {
    logger.info(
      { to: input.to, subject, inviteUrl: input.inviteUrl },
      'Invitation email (console transport — set SMTP_HOST to send for real)',
    )
    logger.debug({ to: input.to, text }, 'Invitation email body')
    return { ok: true, transport: 'console' }
  }

  try {
    await transport.sendMail({
      from: env.MAIL_FROM,
      to: input.to,
      subject,
      text,
      html,
    })
    return { ok: true, transport: 'smtp' }
  } catch (error) {
    logger.warn(
      { err: error, to: input.to, subject },
      'Could not send invitation email',
    )
    return { ok: false, transport: 'smtp', error: error?.message ?? String(error) }
  }
}

module.exports = { sendDocumentInviteEmail }
