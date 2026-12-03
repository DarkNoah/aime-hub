import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import { createAuth, createAuthOptions } from '@aime/auth';
import { getMigrations } from '@aime/auth/migrations';

test(
  '已有账号迁移后可保存、修改和清空联系电话',
  {
    skip: !process.env.TEST_DATABASE_URL,
  },
  async () => {
    const schema = `profile_phone_${randomBytes(8).toString('hex')}`;
    const pool = new Pool({
      connectionString: process.env.TEST_DATABASE_URL,
      options: `-c search_path=${schema}`,
    });
    const origin = 'http://localhost:5173';
    const config = {
      pool,
      webOrigin: origin,
      admins: '',
      secret: randomBytes(32).toString('hex'),
    };
    let createdSchema = false;
    try {
      await pool.query(`CREATE SCHEMA "${schema}"`);
      createdSchema = true;
      const options = createAuthOptions(config);
      const previous = await getMigrations({
        ...options,
        user: { ...options.user, additionalFields: {} },
      });
      await previous.runMigrations();
      await pool.query(
        "INSERT INTO users (id, name, email, email_verified, created_at, updated_at) VALUES ('existing', 'Existing', 'existing@example.test', false, now(), now())",
      );
      const migration = await getMigrations(options);
      await migration.runMigrations();
      assert.deepEqual((await getMigrations(options)).toBeAdded, []);
      assert.equal(
        (
          await pool.query(
            "SELECT phone_number FROM users WHERE id = 'existing'",
          )
        ).rows[0].phone_number,
        null,
      );

      const auth = createAuth(config);
      const registration = await auth.api.signUpEmail({
        body: {
          email: 'phone@example.test',
          name: 'Phone',
          username: 'phone',
          password: randomBytes(20).toString('hex'),
        },
        headers: { origin, host: 'localhost:5173' },
        asResponse: true,
      });
      assert.equal(registration.status, 200);
      const { user } = await registration.json();
      const headers = {
        origin,
        host: 'localhost:5173',
        cookie: registration.headers
          .getSetCookie()
          .map((value) => value.split(';')[0])
          .join('; '),
      };
      async function checkPhone(expected: string | null) {
        const session = await auth.api.getSession({ headers });
        assert.ok(session);
        assert.equal(session.user.phoneNumber, expected);
        assert.equal(
          (
            await pool.query('SELECT phone_number FROM users WHERE id = $1', [
              user.id,
            ])
          ).rows[0].phone_number,
          expected,
        );
      }
      await checkPhone(null);
      await auth.api.updateUser({
        headers,
        body: { phoneNumber: '  +86 010-5555-0100  ' },
      });
      await checkPhone('+86 010-5555-0100');
      await auth.api.updateUser({
        headers,
        body: { phoneNumber: '020-5555-0101 ext. 12' },
      });
      await auth.api.updateUser({ headers, body: { name: 'Updated' } });
      await assert.rejects(
        auth.api.updateUser({ headers, body: { phoneNumber: '0'.repeat(65) } }),
        { status: 'BAD_REQUEST' },
      );
      await checkPhone('020-5555-0101 ext. 12');
      await auth.api.updateUser({ headers, body: { phoneNumber: '  ' } });
      await checkPhone(null);
    } finally {
      try {
        if (createdSchema) await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
      } finally {
        await pool.end();
      }
    }
  },
);
