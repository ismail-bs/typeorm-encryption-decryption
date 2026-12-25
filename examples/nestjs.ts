// NestJS with @nestjs/typeorm. The package needs one thing: a
// "dataSourceFactory" that calls enc.protect().
//
//   npm install @nestjs/common @nestjs/core @nestjs/typeorm rxjs reflect-metadata typeorm sql.js typeorm-encryption-decryption
import 'reflect-metadata';
import { Injectable, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { InjectRepository, TypeOrmModule } from '@nestjs/typeorm';
import { DataSource, Entity, PrimaryGeneratedColumn, Repository } from 'typeorm';
import { createEncryption, generateKey } from 'typeorm-encryption-decryption';

// encryption.ts
export const enc = createEncryption({
  // In an application: () => [{ id: 'k1', key: process.env.FIELD_KEY! }]
  keys: [{ id: 'k1', key: generateKey() }],
  searchKey: generateKey(),
});

// user.entity.ts
@Entity('users')
export class User {
  @PrimaryGeneratedColumn() id!: number;
  @enc.Column({ unique: true, normalize: (email: string) => email.trim().toLowerCase() })
  email!: string;
  // The TypeScript compiler of NestJS writes the types down, so "number" and
  // "Date" need no "type" option.
  @enc.Column() salary!: number;
  @enc.Column() born!: Date;
}

// users.module.ts
@Injectable()
export class UsersService {
  constructor(@InjectRepository(User) private readonly users: Repository<User>) {}

  create(user: Partial<User>): Promise<User> {
    return this.users.save(this.users.create(user));
  }

  findByEmail(email: string): Promise<User | null> {
    return this.users.findOneBy({ email });
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([User])],
  providers: [UsersService],
  exports: [UsersService],
})
export class UsersModule {}

// app.module.ts
@Module({
  imports: [
    TypeOrmModule.forRootAsync({
      useFactory: () => ({ type: 'sqljs' as const, autoLoadEntities: true, synchronize: true }),
      dataSourceFactory: async (options) => enc.protect(new DataSource(options!)).initialize(),
    }),
    UsersModule,
  ],
})
export class AppModule {}

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
  const users = app.get(UsersService, { strict: false });
  const born = new Date('1990-01-02T00:00:00Z');
  await users.create({ email: 'ada@example.com', salary: 5000, born });
  const ada = await users.findByEmail('ADA@example.com');
  if (ada?.salary !== 5000 || ada.born.getTime() !== born.getTime()) throw new Error('wrong value');
  const [stored] = await app.get(DataSource).query('SELECT * FROM users');
  // Every value has the encrypted form. A search for "ada" would be wrong here:
  // random characters spell such a short word now and then.
  const isEncrypted = [stored.email, stored.salary, stored.born].every((value) =>
    /^tfe1\.[\w.-]+$/.test(value),
  );
  if (!isEncrypted) throw new Error('readable value in the database');
  await app.close();
  console.log('nestjs example ok');
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
