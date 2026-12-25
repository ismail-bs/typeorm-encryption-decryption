// Encrypting a column that already holds readable data: add a new column,
// write both, copy, look for duplicates, switch, drop the old one.
//
//   npx tsx --tsconfig examples/tsconfig.json examples/existing-table.ts
import 'reflect-metadata';
import { createEncryption, generateKey } from 'typeorm-encryption-decryption';
import { Column, DataSource, Entity, IsNull, Not, PrimaryGeneratedColumn } from 'typeorm';

const enc = createEncryption({
  keys: [{ id: 'k1', key: generateKey() }],
  searchKey: generateKey(),
});
const lower = (email: string): string => email.trim().toLowerCase();

// 1. The encrypted column next to the old one. "migration:generate" writes the
//    SQL. From this deployment on, the application writes both columns. The
//    column is searchable but not unique yet, see step 3.
@Entity('users')
class User {
  @PrimaryGeneratedColumn({ type: 'int' }) id!: number;
  @Column({ type: 'varchar', name: 'email', nullable: true }) emailPlain!: string | null;
  @enc.Column({
    name: 'email_encrypted',
    // The name that the values are bound to, so the column can be renamed later.
    context: 'users.email',
    searchable: true,
    normalize: lower,
    nullable: true,
  })
  email!: string | null;
}

async function main(): Promise<void> {
  const dataSource = enc.protect(
    new DataSource({ type: 'sqljs', entities: [User], synchronize: true }),
  );
  await dataSource.initialize();
  const users = dataSource.getRepository(User);
  // The data that was there before.
  const old = Array.from({ length: 1000 }, (_, i) => ({ emailPlain: `user${i}@example.com` }));
  await users.insert([...old, { emailPlain: 'User7@example.com' }]);

  // 2. Copy the old values, a few hundred rows at a time.
  for (;;) {
    const rows = await users.find({
      select: { id: true, emailPlain: true },
      where: { email: IsNull(), emailPlain: Not(IsNull()) },
      order: { id: 'ASC' },
      take: 300,
    });
    if (rows.length === 0) break;
    await dataSource.transaction(async (manager) => {
      for (const { id, emailPlain } of rows) {
        // Only if the application did not write the row in the meantime.
        const unchanged = { id, emailPlain: emailPlain as string, email: IsNull() };
        await manager.update(User, unchanged, { email: emailPlain });
      }
    });
    console.log('copied up to id', rows[rows.length - 1].id);
  }

  // 3. Before "unique: true": values that are the same after "normalize". The
  //    hash column is an ordinary column, so the database can group by it.
  const duplicates = await dataSource.query(
    `SELECT email_encrypted_hash AS hash, COUNT(*) AS n FROM users
     GROUP BY email_encrypted_hash HAVING COUNT(*) > 1`,
  );
  for (const { hash, n } of duplicates) {
    const rows = await dataSource.query('SELECT id FROM users WHERE email_encrypted_hash = ?', [
      hash,
    ]);
    console.log(n, 'rows with one email, ids', rows.map(({ id }: { id: number }) => id).join(', '));
  }

  // 4. Read and search the new column. When no server uses the old one any
  //    more, remove "emailPlain" and let a migration drop it. The readable
  //    values stay in backups and in the logs of the database until those expire.
  console.log(await users.findOneBy({ email: 'user777@example.com' }));
  await dataSource.destroy();
}
void main();
