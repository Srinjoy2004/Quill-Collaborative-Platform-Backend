'use strict'

const z = require('zod')

/** Roles the owner can hand out; `owner` is never assignable. */
const ASSIGNABLE_ROLES = ['editor', 'commenter', 'viewer']

const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3, 'Enter a valid email address.')
  .max(254, 'Enter a valid email address.')
  .email('Enter a valid email address.')

const titleSchema = z
  .string()
  .trim()
  .min(1, 'Title is required.')
  .max(200, 'Title must be at most 200 characters long.')

const createDocumentSchema = z.object({
  title: titleSchema.optional(),
})

const updateDocumentSchema = z
  .object({
    title: titleSchema.optional(),
    previewText: z
      .string()
      .max(2000, 'Preview text must be at most 2000 characters long.')
      .optional(),
  })
  .refine((value) => value.title !== undefined || value.previewText !== undefined, {
    message: 'Provide at least one field to update.',
  })

const inviteMemberSchema = z.object({
  email: emailSchema,
  role: z.enum(ASSIGNABLE_ROLES),
})

const updateMemberRoleSchema = z.object({
  role: z.enum(ASSIGNABLE_ROLES),
})

module.exports = {
  ASSIGNABLE_ROLES,
  createDocumentSchema,
  updateDocumentSchema,
  inviteMemberSchema,
  updateMemberRoleSchema,
}
