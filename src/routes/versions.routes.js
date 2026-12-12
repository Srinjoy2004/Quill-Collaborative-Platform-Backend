'use strict'

const { Router } = require('express')

const { requireAuth } = require('../auth/middleware')
const { validateBody } = require('../middleware/validate')
const { createVersionSchema } = require('../validators/docs.schemas')
const { asyncHandler } = require('../utils/asyncHandler')
const versionsService = require('../services/versions.service')

/**
 * Nested under `/api/docs/:docId/versions`. `mergeParams` exposes `docId`.
 */
const versionsRouter = Router({ mergeParams: true })

versionsRouter.use(requireAuth)

/** GET /api/docs/:docId/versions → 200 { versions } — any member */
versionsRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const versions = await versionsService.listVersions(
      req.auth.user.id,
      req.params.docId,
    )
    res.status(200).json({ versions })
  }),
)

/** POST /api/docs/:docId/versions → 201 { version } — editors and owners */
versionsRouter.post(
  '/',
  validateBody(createVersionSchema),
  asyncHandler(async (req, res) => {
    const version = await versionsService.createVersion(
      req.auth.user.id,
      req.params.docId,
      req.body,
    )
    res.status(201).json({ version })
  }),
)

/** GET /api/docs/:docId/versions/:versionId → 200 { version } — any member */
versionsRouter.get(
  '/:versionId',
  asyncHandler(async (req, res) => {
    const version = await versionsService.getVersion(
      req.auth.user.id,
      req.params.docId,
      req.params.versionId,
    )
    res.status(200).json({ version })
  }),
)

/** POST /api/docs/:docId/versions/:versionId/restore → 200 { doc, version } */
versionsRouter.post(
  '/:versionId/restore',
  asyncHandler(async (req, res) => {
    const result = await versionsService.restoreVersion(
      req.auth.user.id,
      req.params.docId,
      req.params.versionId,
    )
    res.status(200).json(result)
  }),
)

/** DELETE /api/docs/:docId/versions/:versionId → 204 — owner or author */
versionsRouter.delete(
  '/:versionId',
  asyncHandler(async (req, res) => {
    await versionsService.deleteVersion(
      req.auth.user.id,
      req.params.docId,
      req.params.versionId,
    )
    res.status(204).end()
  }),
)

module.exports = { versionsRouter }
