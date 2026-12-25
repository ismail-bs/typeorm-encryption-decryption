/**
 * Types that users see, compiled against dist/ with TypeORM 0.3 and 1.x
 * (npm run test:types). Nothing here runs.
 */
import { DataSource, Entity, In, PrimaryGeneratedColumn } from 'typeorm';
import {
  createEncryption,
  createKeyProvider,
  encryptionStatus,
  generateKey,
  reencrypt,
  UnsupportedQueryError,
  type ColumnStatus,
  type KeyProvider,
  type ReencryptResult,
} from 'typeorm-encryption-decryption';

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const check = <T extends true>(): T => true as T;

const enc = createEncryption({ keys: () => [{ id: 'k1', key: 'x' }], searchKey: () => 'y' });
createEncryption({ keys: [{ id: 'k1', key: Buffer.alloc(32, 1) }], searchKey: ['a', 'b'] });
export const provider: KeyProvider = createKeyProvider({
  load: async () => ({ keys: [{ id: 'k1', key: generateKey() }], searchKey: generateKey() }),
});
createEncryption({ keyProvider: provider });
// @ts-expect-error unknown option
createEncryption({ keys: [], salt: 'x' });

@Entity('users')
export class User {
  @PrimaryGeneratedColumn() id!: number;
  @enc.Column({ unique: true, normalize: (email: string) => email.trim().toLowerCase() })
  email!: string;
  @enc.Column({ searchable: true, normalize: false }) phone!: string;
  @enc.Column() age!: number;
  @enc.Column({ type: 'json', nullable: true }) meta!: { city: string } | null;
  @enc.Column({ context: 'users.ssn', name: 'ssn', select: false, comment: 'x' }) ssn!: string;
}
// @ts-expect-error a default would be stored as a readable value
enc.Column({ default: 'x' });
// @ts-expect-error not a type of an encrypted column
enc.Column({ type: 'varchar' });

export async function use(): Promise<void> {
  const source = enc.protect(new DataSource({ type: 'postgres', entities: [User] }));
  check<Equal<typeof source, DataSource>>();
  const user = await source.getRepository(User).findOneBy({ email: In(['a']) });
  check<Equal<typeof user, User | null>>();
  void user;
  const result = await reencrypt(source, User, {
    batchSize: 10,
    onProgress: ({ scanned, cursor }) => console.log(scanned, cursor?.length),
  });
  check<Equal<typeof result, ReencryptResult>>();
  await reencrypt(source.manager, 'users', { dryRun: true, after: result.cursor });
  const status = await encryptionStatus(source, User);
  check<Equal<typeof status, Record<string, ColumnStatus>>>();
  void status;
  if (Math.random() > 2) throw new UnsupportedQueryError('x');
}
