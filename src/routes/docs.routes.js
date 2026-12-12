'use strict'

const { Router } = require('express')

const { requireAuth } = require('../auth/middleware')
const { validateBody } = require('../middleware/validate')
const {
  createDocumentSchema,
  updateDocumentSchema,
  inviteMemberSchema,
  updateMemberRoleSchema,
} = require('../validators/docs.schemas')
const { asyncHandler } = require('../utils/asyncHandler')
const docsService = require('../services/docs.service')
const exportService = require('../services/export.service')

const docsRouter = Router()

docsRouter.use(requireAuth)

/** GET /api/docs?q=<search> → 200 { docs } */
docsRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const search = typeof req.query.q === 'string' ? req.query.q : ''
    const docs = await docsService.listDocuments(req.auth.user.id, search)
    res.status(200).json({ docs })
  }),
)

/** POST /api/docs → 201 { doc } */
docsRouter.post(
  '/',
  validateBody(createDocumentSchema),
  asyncHandler(async (req, res) => {
    const doc = await docsService.createDocument(req.auth.user.id, req.body)
    res.status(201).json({ doc })
  }),
)

/** GET /api/docs/:docId/export?format=html|txt|md|pdf|docx → file download — any member */
docsRouter.get(
  '/:docId/export',
  asyncHandler(async (req, res) => {
    const file = await exportService.exportDocument(
      req.auth.user.id,
      req.params.docId,
      req.query.format,
    )

    res.setHeader('Content-Type', file.contentType)
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${file.filename}"`,
    )
    res.setHeader('Cache-Control', 'no-store')
    res.status(200).send(file.content)
  }),
)

/** GET /api/docs/:docId → 200 { doc } (with members) */
docsRouter.get(
  '/:docId',
  asyncHandler(async (req, res) => {
    const doc = await docsService.getDocument(req.auth.user.id, req.params.docId)
    res.status(200).json({ doc })
  }),
)

/** PATCH /api/docs/:docId → 200 { doc } — editors and owners */
docsRouter.patch(
  '/:docId',
  validateBody(updateDocumentSchema),
  asyncHandler(async (req, res) => {
    const doc = await docsService.updateDocument(
      req.auth.user.id,
      req.params.docId,
      req.body,
    )
    res.status(200).json({ doc })
  }),
)

/** DELETE /api/docs/:docId → 204 — owner only */
docsRouter.delete(
  '/:docId',
  asyncHandler(async (req, res) => {
    await docsService.deleteDocument(req.auth.user.id, req.params.docId)
    res.status(204).end()
  }),
)

/** GET /api/docs/:docId/members → 200 { members, invites } */
docsRouter.get(
  '/:docId/members',
  asyncHandler(async (req, res) => {
    const access = await docsService.listMembers(req.auth.user.id, req.params.docId)
    res.status(200).json(access)
  }),
)

/** POST /api/docs/:docId/members → 201 { members, invites } — owner only */
docsRouter.post(
  '/:docId/members',
  validateBody(inviteMemberSchema),
  asyncHandler(async (req, res) => {
    const access = await docsService.inviteMember(
      req.auth.user.id,
      req.params.docId,
      req.body,
    )
    res.status(201).json(access)
  }),
)

/** PATCH /api/docs/:docId/members/:userId → 200 { members, invites } — owner only */
docsRouter.patch(
  '/:docId/members/:userId',
  validateBody(updateMemberRoleSchema),
  asyncHandler(async (req, res) => {
    const access = await docsService.updateMemberRole(
      req.auth.user.id,
      req.params.docId,
      req.params.userId,
      req.body.role,
    )
    res.status(200).json(access)
  }),
)

/** DELETE /api/docs/:docId/invites/:inviteId → 200 { members, invites } — owner only */
docsRouter.delete(
  '/:docId/invites/:inviteId',
  asyncHandler(async (req, res) => {
    const access = await docsService.revokeInvite(
      req.auth.user.id,
      req.params.docId,
      req.params.inviteId,
    )
    res.status(200).json(access)
  }),
)

/** POST /api/docs/:docId/invites/:inviteId/resend → 200 { members, invites } — owner only */
docsRouter.post(
  '/:docId/invites/:inviteId/resend',
  asyncHandler(async (req, res) => {
    const access = await docsService.resendInvite(
      req.auth.user.id,
      req.params.docId,
      req.params.inviteId,
    )
    res.status(200).json(access)
  }),
)

/** DELETE /api/docs/:docId/members/:userId → 204 — owner, or leaving yourself */
docsRouter.delete(
  '/:docId/members/:userId',
  asyncHandler(async (req, res) => {
    await docsService.removeMember(
      req.auth.user.id,
      req.params.docId,
      req.params.userId,
    )
    res.status(204).end()
  }),
)

module.exports = { docsRouter }
