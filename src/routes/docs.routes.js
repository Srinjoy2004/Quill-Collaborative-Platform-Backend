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

/** GET /api/docs/:docId/members → 200 { members } */
docsRouter.get(
  '/:docId/members',
  asyncHandler(async (req, res) => {
    const members = await docsService.listMembers(req.auth.user.id, req.params.docId)
    res.status(200).json({ members })
  }),
)

/** POST /api/docs/:docId/members → 201 { members } — owner only */
docsRouter.post(
  '/:docId/members',
  validateBody(inviteMemberSchema),
  asyncHandler(async (req, res) => {
    const members = await docsService.inviteMember(
      req.auth.user.id,
      req.params.docId,
      req.body,
    )
    res.status(201).json({ members })
  }),
)

/** PATCH /api/docs/:docId/members/:userId → 200 { members } — owner only */
docsRouter.patch(
  '/:docId/members/:userId',
  validateBody(updateMemberRoleSchema),
  asyncHandler(async (req, res) => {
    const members = await docsService.updateMemberRole(
      req.auth.user.id,
      req.params.docId,
      req.params.userId,
      req.body.role,
    )
    res.status(200).json({ members })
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
