'use strict'

const { Router } = require('express')

const { authRouter } = require('./auth.routes')
const { docsRouter } = require('./docs.routes')
const { versionsRouter } = require('./versions.routes')

const apiRouter = Router()

apiRouter.use('/auth', authRouter)
// Mounted before `/docs` so the nested version routes win.
apiRouter.use('/docs/:docId/versions', versionsRouter)
apiRouter.use('/docs', docsRouter)

module.exports = { apiRouter }
