'use strict'

const { Schema, model } = require('mongoose')

const userSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    // Never returned unless a query explicitly selects it.
    passwordHash: { type: String, required: true, select: false },
    avatarUrl: { type: String, default: null },
  },
  {
    timestamps: true,
    versionKey: false,
  },
)

const User = model('User', userSchema)

module.exports = { User }
