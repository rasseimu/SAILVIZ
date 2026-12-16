// test/video-delete-domain.test.js — canDeleteVideo(純関数)。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canDeleteVideo } from '../server/domain/videoDelete.js';

const v = { orgId: 'o1', uploaderUserId: 'u1' };
const user = (userId, orgIds = ['o1']) => ({ kind: 'user', userId, orgIds });

test('uploader and org admin can delete; other members, outsiders, legacy cannot', () => {
  assert.equal(canDeleteVideo(user('u1'), v), true);
  assert.equal(canDeleteVideo(user('u2'), v, { isOrgAdmin: true }), true);
  assert.equal(canDeleteVideo(user('u2'), v), false);
  assert.equal(canDeleteVideo(user('u1', ['o2']), v), false, 'uploader who left the org');
  assert.equal(canDeleteVideo(user('u2', ['o2']), v, { isOrgAdmin: true }), false, 'admin of another org');
  assert.equal(canDeleteVideo({ kind: 'legacy' }, v, { isOrgAdmin: true }), false);
  assert.equal(canDeleteVideo(null, v), false);
  assert.equal(canDeleteVideo(user('u1'), { orgId: 'o1', uploaderUserId: 'deleted-v9' }), false, 'an unlinked uploader matches no real user');
  assert.equal(canDeleteVideo(user('u2'), { orgId: 'o1', uploaderUserId: 'deleted-v9' }, { isOrgAdmin: true }), true, 'admins can still delete it');
});
