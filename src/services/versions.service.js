'use strict'

const mongoose = require('mongoose')

const { Document } = require('../models/Document')
const { Version } = require('../models/Version')
const { requireDocument } = require('./docs.service')
const { ApiError } = require('../utils/ApiError')
const {
  toDocumentSummary,
  toVersionDetail,
  toVersionSummary,
} = require('../serializers/document')

/** Keeps a single document's history bounded. */
const MAX_VERSIONS_PER_DOCUMENT = 200

function versionNotFound() {
  return ApiError.notFound('Version not found.', 'VERSION_NOT_FOUND')
}

function ensureVersionId(id) {
  if (!mongoose.isValidObjectId(id)) throw versionNotFound()
  return id
}

/** Loads a version that belongs to the given document, or throws 404. */
async function findVersion(docId, versionId, { populateAuthor = true } = {}) {
  ensureVersionId(versionId)

  let query = Version.findOne({ _id: versionId, docId })
  if (populateAuthor) query = query.populate('createdBy', 'name')

  const version = await query.lean()
  if (!version) throw versionNotFound()
  return version
}

/**
 * Any member can read the history. The list intentionally omits document
 * content; callers fetch a single version for the preview.
 *
 * @param {string} userId
 * @param {string} docId
 */
async function listVersions(userId, docId) {
  const { doc } = await requireDocument(docId, userId)

  const versions = await Version.find({ docId: doc._id })
    .sort({ createdAt: -1 })
    .limit(MAX_VERSIONS_PER_DOCUMENT)
    .populate('createdBy', 'name')
    .lean()

  return versions.map(toVersionSummary)
}

/**
 * Any member can preview a version, including its restorable content.
 *
 * @param {string} userId
 * @param {string} docId
 * @param {string} versionId
 */
async function getVersion(userId, docId, versionId) {
  const { doc } = await requireDocument(docId, userId)
  const version = await findVersion(doc._id, versionId)
  return toVersionDetail(version)
}

/**
 * Editors and owners capture the current document state as a named version.
 *
 * @param {string} userId
 * @param {string} docId
 * @param {{ name: string, previewHtml?: string, previewText?: string,
 *           contentJSON?: unknown }} input
 */
async function createVersion(userId, docId, input) {
  const { doc } = await requireDocument(docId, userId, 'editor')

  const count = await Version.countDocuments({ docId: doc._id })
  if (count >= MAX_VERSIONS_PER_DOCUMENT) {
    throw ApiError.conflict(
      `This document already has the maximum of ${MAX_VERSIONS_PER_DOCUMENT} versions. Delete one before saving another.`,
      'VERSION_LIMIT_REACHED',
    )
  }

  const version = await Version.create({
    docId: doc._id,
    name: input.name.trim(),
    previewHtml: input.previewHtml ?? '',
    previewText: input.previewText ?? '',
    contentJSON: input.contentJSON ?? null,
    createdBy: userId,
  })

  await version.populate('createdBy', 'name')
  return toVersionSummary(version)
}

/**
 * Editors and owners restore a version. The actual content replacement happens
 * in the client's collaborative editor when the returned content is applied, so
 * every connected peer converges through Yjs (see PLAN.md §7).
 *
 * @param {string} userId
 * @param {string} docId
 * @param {string} versionId
 */
async function restoreVersion(userId, docId, versionId) {
  const { doc, membership } = await requireDocument(docId, userId, 'editor')
  const version = await findVersion(doc._id, versionId)

  const updated = await Document.findByIdAndUpdate(
    doc._id,
    {
      $set: {
        updatedAt: new Date(),
        previewText: version.previewText ?? '',
      },
    },
    { returnDocument: 'after' },
  )
    .populate('ownerId', 'name')
    .lean()

  return {
    doc: toDocumentSummary(updated, membership.role, updated.ownerId),
    version: toVersionDetail(version),
  }
}

/**
 * The document owner can delete any version; an editor can delete only the
 * versions they created.
 *
 * @param {string} userId
 * @param {string} docId
 * @param {string} versionId
 */
async function deleteVersion(userId, docId, versionId) {
  const { doc, membership } = await requireDocument(docId, userId)
  const version = await findVersion(doc._id, versionId, { populateAuthor: false })

  const isOwner = membership.role === 'owner'
  const isAuthor = String(version.createdBy) === String(userId)
  if (!isOwner && !isAuthor) {
    throw ApiError.forbidden(
      'Only the document owner or the version author can delete this version.',
      'INSUFFICIENT_ROLE',
    )
  }

  await Version.deleteOne({ _id: version._id })
}

module.exports = {
  MAX_VERSIONS_PER_DOCUMENT,
  listVersions,
  getVersion,
  createVersion,
  restoreVersion,
  deleteVersion,
}
