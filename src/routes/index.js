'use strict'

const { Router } = require('express')

const { authRouter } = require('./auth.routes')
const { docsRouter } = require('./docs.routes')

const apiRouter = Router()

apiRouter.use('/auth', authRouter)
apiRouter.use('/docs', docsRouter)

module.exports = { apiRouter }
