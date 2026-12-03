// Run with: node --test code/test/
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { greeting } from '../src/greeting.mjs'

test('greets a person by name', () => {
  assert.equal(greeting('Ana'), 'Hello, Ana.')
})

test('trims the name', () => {
  assert.equal(greeting('  Luis '), 'Hello, Luis.')
})

test('falls back when there is no name', () => {
  assert.equal(greeting(), 'Hello, there.')
  assert.equal(greeting('   '), 'Hello, there.')
})
