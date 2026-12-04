const db = require('./pool');

// Changes that CREATE ... IF NOT EXISTS cannot express: reshaping a table that
// already holds data. Each one checks the database's current shape rather than
// keeping a version number, so running it twice is a no-op and a database at
// any earlier point catches up in one go.
//
// Run inside the same advisory lock as the schema, so simultaneous cold starts
// can't attempt the same reshaping at once.

const columnExists = async (table, column) =>
  Boolean(
    await db.get(
      `SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = ? AND column_name = ?`,
      [table, column]
    )
  );

// Reading a column's default is how a change of mind about a default becomes a
// shape this file can check, the same way an added column is.
const columnDefaults = async (table, column, value) =>
  Boolean(
    await db.get(
      `SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = ? AND column_name = ?
         AND column_default = ?`,
      [table, column, value]
    )
  );

const tableExists = async (table) =>
  Boolean(
    await db.get(
      `SELECT 1 FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = ?`,
      [table]
    )
  );

// Before households existed there was exactly one budget, implicitly shared by
// everyone who could sign in. That becomes a real household, owned by the
// earliest user, with everyone else a member of it — which is what they
// effectively already were.
async function adoptExistingDataIntoAHousehold(t) {
  const orphans = await t.get('SELECT COUNT(*) AS count FROM persons WHERE household_id IS NULL');
  const strayAccounts = await t.get(
    'SELECT COUNT(*) AS count FROM accounts WHERE household_id IS NULL'
  );
  const straySettings = (await tableExists('settings'))
    ? await t.get('SELECT COUNT(*) AS count FROM settings WHERE household_id IS NULL')
    : { count: 0 };

  if (orphans.count === 0 && strayAccounts.count === 0 && straySettings.count === 0) return null;

  const household = await t.get(
    'INSERT INTO households (name) VALUES (?) RETURNING id',
    ['Our household']
  );

  await t.run('UPDATE persons SET household_id = ? WHERE household_id IS NULL', [household.id]);
  await t.run('UPDATE accounts SET household_id = ? WHERE household_id IS NULL', [household.id]);
  await t.run('UPDATE settings SET household_id = ? WHERE household_id IS NULL', [household.id]);

  // Everyone who could already sign in keeps the access they had. The first
  // account created becomes the owner, being the one that set the app up.
  const users = await t.all('SELECT id FROM users ORDER BY id');
  for (const [index, user] of users.entries()) {
    await t.run(
      `INSERT INTO household_members (household_id, user_id, role) VALUES (?, ?, ?)
       ON CONFLICT (household_id, user_id) DO NOTHING`,
      [household.id, user.id, index === 0 ? 'owner' : 'editor']
    );
  }

  return { household: household.id, people: orphans.count, users: users.length };
}

// Works out, for households that already exist, which person each login is —
// without ever guessing.
//
// Two passes. The first matches on name, which is certain enough: a login
// called "faisal" in a household with exactly one person called "Faisal" is
// that person. The second is elimination, and only runs where it is a
// deduction rather than a hunch — as many members as people, and exactly one
// of each left over. That last pair is forced, because there is no spare
// person for it to be wrong about.
//
// A household with a person who has no login (a child's savings) has more
// people than members, so elimination never fires there at all. Anything left
// unmatched stays null and the app behaves exactly as it did before.
async function linkPeopleToTheirLogins(t) {
  const households = await t.all('SELECT id FROM households');
  let linked = 0;

  for (const household of households) {
    const people = await t.all(
      'SELECT id, name, user_id FROM persons WHERE household_id = ? ORDER BY id',
      [household.id]
    );
    const members = await t.all(
      `SELECT m.user_id, u.username FROM household_members m
       JOIN users u ON u.id = m.user_id
       WHERE m.household_id = ? ORDER BY m.user_id`,
      [household.id]
    );

    const taken = new Set(people.map((p) => p.user_id).filter(Boolean));
    const free = () => people.filter((p) => !p.user_id);

    const claim = async (person, userId) => {
      await t.run('UPDATE persons SET user_id = ? WHERE id = ?', [userId, person.id]);
      person.user_id = userId;
      taken.add(userId);
      linked += 1;
    };

    // Pass one: an unambiguous name match.
    for (const member of members) {
      if (taken.has(member.user_id)) continue;
      const matches = free().filter(
        (p) => p.name.trim().toLowerCase() === member.username.trim().toLowerCase()
      );
      if (matches.length === 1) await claim(matches[0], member.user_id);
    }

    // Pass two: elimination, only where the counts say nobody is left out.
    if (people.length !== members.length) continue;
    const strays = members.filter((m) => !taken.has(m.user_id));
    if (strays.length === 1 && free().length === 1) {
      await claim(free()[0], strays[0].user_id);
    }
  }

  return linked;
}

async function run() {
  const notes = [];

  // The columns arrive nullable so existing rows survive the addition, are
  // filled in below, and only then become NOT NULL.
  const additions = [
    ['persons', 'household_id'],
    ['accounts', 'household_id'],
    ['settings', 'household_id'],
  ];

  const added = [];
  for (const [table, column] of additions) {
    if (!(await tableExists(table))) continue;
    if (await columnExists(table, column)) continue;
    await db.exec(
      `ALTER TABLE ${table} ADD COLUMN ${column} integer REFERENCES households(id) ON DELETE CASCADE`
    );
    added.push(table);
  }

  if ((await tableExists('users')) && !(await columnExists('users', 'email'))) {
    await db.exec('ALTER TABLE users ADD COLUMN email text');
    notes.push('accounts can now hold an email address');
  }

  // Asking for a passkey before showing amounts.
  if ((await tableExists('users')) && !(await columnExists('users', 'lock_amounts'))) {
    await db.exec('ALTER TABLE users ADD COLUMN lock_amounts boolean NOT NULL DEFAULT true');
    notes.push('amounts can be kept behind a passkey');
  }

  // Each person's own colour for the app.
  if ((await tableExists('users')) && !(await columnExists('users', 'accent'))) {
    await db.exec('ALTER TABLE users ADD COLUMN accent text');
    notes.push('each person can choose their own colour');
  }

  // It shipped defaulting to off, which meant it protected only the people who
  // went looking for it. On is the better default now that it is dormant
  // without a passkey — nobody can be locked out by it, so there is nothing to
  // be careful of.
  //
  // The column's own default is the one-shot signal: once it reads `true` this
  // never fires again, so anyone who deliberately switches it off afterwards
  // stays off.
  if (await columnDefaults('users', 'lock_amounts', 'false')) {
    await db.exec('ALTER TABLE users ALTER COLUMN lock_amounts SET DEFAULT true');
    await db.exec('UPDATE users SET lock_amounts = true');
    notes.push('amounts are kept behind a passkey by default');
  }

  // Recurring items gained a direction when salary joined subscriptions.
  // Everything that existed before was money going out.
  if ((await tableExists('subscriptions')) && !(await columnExists('subscriptions', 'direction'))) {
    await db.exec(
      `ALTER TABLE subscriptions ADD COLUMN direction text NOT NULL DEFAULT 'expense'
         CHECK (direction IN ('expense','income'))`
    );
    notes.push('recurring items can now be income as well as spending');
  }

  // Who recorded a transaction. Stays nullable: entries made before this
  // existed genuinely have no author, and guessing at one would be a lie.
  if ((await tableExists('transactions')) && !(await columnExists('transactions', 'created_by'))) {
    await db.exec(
      'ALTER TABLE transactions ADD COLUMN created_by integer REFERENCES users(id) ON DELETE SET NULL'
    );
    notes.push('transactions now record who added them');
  }

  // The market rate at the time of a move between currencies, kept on the
  // arriving leg so the rate the bank gave can be judged against it later.
  // Moves made before this have none, and the month's recorded rate stands in.
  if ((await tableExists('transactions')) && !(await columnExists('transactions', 'market_rate'))) {
    await db.exec('ALTER TABLE transactions ADD COLUMN market_rate double precision');
    notes.push('moves between currencies remember the market rate');
  }

  // Checking an account against the bank: the entry kinds a correction is
  // written as, and the day it was last checked. The kind list is a CHECK
  // constraint, found by what it says rather than by name, since a database
  // carried over from SQLite may have named it differently.
  if (await tableExists('transactions')) {
    const kindChecks = await db.all(
      `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'transactions'::regclass AND contype = 'c'`
    );
    const kindCheck = kindChecks.find((c) => /\bkind\b/.test(c.def) && /transfer_out/.test(c.def));
    if (kindCheck && !/correction_in/.test(kindCheck.def)) {
      await db.exec(`ALTER TABLE transactions DROP CONSTRAINT "${kindCheck.conname}"`);
      await db.exec(
        `ALTER TABLE transactions ADD CONSTRAINT transactions_kind_check
           CHECK (kind IN ('income','expense','transfer_in','transfer_out','correction_in','correction_out'))`
      );
      notes.push('an account can be corrected to match the bank');
    }
  }
  if ((await tableExists('accounts')) && !(await columnExists('accounts', 'checked_on'))) {
    await db.exec('ALTER TABLE accounts ADD COLUMN checked_on text');
  }

  // settings used to be keyed by `key` alone. Once it is per-household the
  // primary key has to include the household, or two households cannot each
  // have their own primary currency.
  if (await tableExists('settings')) {
    const pk = await db.get(
      `SELECT COUNT(*) AS columns
       FROM information_schema.key_column_usage k
       JOIN information_schema.table_constraints c
         ON c.constraint_name = k.constraint_name AND c.table_schema = k.table_schema
       WHERE c.table_schema = 'public' AND c.table_name = 'settings'
         AND c.constraint_type = 'PRIMARY KEY'`
    );
    if (pk.columns === 1) {
      await db.exec('ALTER TABLE settings DROP CONSTRAINT IF EXISTS settings_pkey');
      notes.push('settings is now keyed per household');
    }
  }

  const adopted = await db.tx(adoptExistingDataIntoAHousehold);
  if (adopted) {
    notes.push(
      `moved ${adopted.people} existing people into a household and gave ${adopted.users} login(s) access to it`
    );
  }

  // Safe now that every row has one: anything inserted from here on must say
  // which household it belongs to.
  for (const table of added) {
    const nulls = await db.get(`SELECT COUNT(*) AS count FROM ${table} WHERE household_id IS NULL`);
    if (nulls.count === 0) {
      await db.exec(`ALTER TABLE ${table} ALTER COLUMN household_id SET NOT NULL`);
    }
  }

  if (await tableExists('settings')) {
    await db.exec(
      `DO $$ BEGIN
         ALTER TABLE settings ADD CONSTRAINT settings_pkey PRIMARY KEY (household_id, key);
       EXCEPTION WHEN duplicate_table OR invalid_table_definition THEN NULL;
       END $$`
    );
  }

  // ── Which person is which login ────────────────────────────────────────
  // Deliberately nullable and deliberately separate from the two tables it
  // joins: a person is whose money an account holds, a user is someone who can
  // open the app, and a household may hold a person with no login at all — a
  // child's savings, say. This only records that some of them are the same
  // human, which is what lets the app show you your own money first.
  if ((await tableExists('persons')) && !(await columnExists('persons', 'user_id'))) {
    await db.exec(
      'ALTER TABLE persons ADD COLUMN user_id integer REFERENCES users(id) ON DELETE SET NULL'
    );
    // One each way, per household: a login is at most one person here, and a
    // person is at most one login.
    await db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_persons_user_household
         ON persons (household_id, user_id) WHERE user_id IS NOT NULL`
    );
    const linked = await db.tx(linkPeopleToTheirLogins);
    notes.push(
      linked > 0
        ? `matched ${linked} person(s) to the login that is them`
        : 'people can now be matched to their login'
    );
  }

  // Households created before the creator was linked to a person.
  //
  // Creating a household used to insert its people with no user_id at all, so
  // the person who set it up — almost always the first name in the form, which
  // asks for their own — was a member the app could not address. No arrival
  // notification, and their own accounts did not lead their dashboard.
  //
  // Only where it is a deduction rather than a hunch: the owner has no person,
  // and the earliest person in the household has no login. That is the pair the
  // creation form produced. Anything else is left for the app to ask about,
  // because a wrong link sends somebody else's money notices to the wrong
  // phone, and that is worse than no link at all.
  if ((await tableExists('persons')) && (await columnExists('persons', 'user_id'))) {
    const orphanOwners = await db.all(
      `SELECT m.household_id, m.user_id
       FROM household_members m
       WHERE m.role = 'owner'
         AND NOT EXISTS (
           SELECT 1 FROM persons p
           WHERE p.household_id = m.household_id AND p.user_id = m.user_id
         )`
    );
    let claimed = 0;
    for (const owner of orphanOwners) {
      const first = await db.get(
        'SELECT id, user_id FROM persons WHERE household_id = ? ORDER BY id LIMIT 1',
        [owner.household_id]
      );
      if (!first || first.user_id) continue;
      await db.run('UPDATE persons SET user_id = ? WHERE id = ?', [owner.user_id, first.id]);
      claimed += 1;
    }
    if (claimed > 0) notes.push(`${claimed} household owner(s) matched to their own person`);
  }

  // ── Push subscriptions ─────────────────────────────────────────────────
  // One row per browser that has agreed to be notified — a person with a phone
  // and a laptop has two, and they expire independently.
  //
  // The endpoint is the address the push service gave us and is unique on its
  // own, so re-subscribing the same browser updates rather than duplicating.
  // The two keys are what the payload is encrypted to; the server can write
  // them but never reads anything back through them.
  await db.exec(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id          integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      user_id     integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      endpoint    text NOT NULL UNIQUE,
      p256dh      text NOT NULL,
      auth        text NOT NULL,
      -- Only to tell one device from another in a list. Never matched on.
      label       text,
      created_at  timestamptz NOT NULL DEFAULT now(),
      last_sent_at timestamptz,
      -- Set when the push service says the endpoint is gone, so a dead device
      -- stops being tried without losing the record of it having existed.
      failed_at   timestamptz
    )`);
  await db.exec(
    'CREATE INDEX IF NOT EXISTS push_subscriptions_user ON push_subscriptions(user_id)'
  );

  // ── Passkeys ───────────────────────────────────────────────────────────
  // A second factor after the password. Three tables rather than columns on
  // `users`, because each is a list: a person has several devices, ten recovery
  // codes, and one sign-in in flight at a time.
  //
  // The public key is exactly that — public. Losing the database to someone
  // gives them nothing they can sign with, which is the point of the whole
  // exercise and the reason this is worth more than a shared secret.
  await db.exec(`
    CREATE TABLE IF NOT EXISTS credentials (
      id            integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      user_id       integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      credential_id text NOT NULL UNIQUE,
      public_key    text NOT NULL,
      -- Bumped by the authenticator on every use. A count that goes backwards
      -- means the credential has been cloned.
      counter       bigint NOT NULL DEFAULT 0,
      transports    text,
      label         text NOT NULL,
      created_at    timestamptz NOT NULL DEFAULT now(),
      last_used_at  timestamptz
    )`);

  // Hashed with the same scrypt the passwords use: a recovery code is a
  // password that happens to be machine-generated and single use.
  await db.exec(`
    CREATE TABLE IF NOT EXISTS recovery_codes (
      id        integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      user_id   integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      code_hash text NOT NULL,
      used_at   timestamptz
    )`);

  // The half-authenticated state: password accepted, second factor still
  // owed. `attempts` lives here rather than in the in-memory map the password
  // limiter uses — on a serverless host that map is per instance and resets
  // constantly, which is tolerable for a password and not for six digits.
  await db.exec(`
    CREATE TABLE IF NOT EXISTS login_challenges (
      id         text PRIMARY KEY,
      user_id    integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind       text NOT NULL CHECK (kind IN ('register','login')),
      challenge  text NOT NULL,
      attempts   integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL
    )`);

  await db.exec('CREATE INDEX IF NOT EXISTS idx_credentials_user ON credentials(user_id)');
  await db.exec('CREATE INDEX IF NOT EXISTS idx_recovery_codes_user ON recovery_codes(user_id)');
  await db.exec(
    'CREATE INDEX IF NOT EXISTS idx_login_challenges_expiry ON login_challenges(expires_at)'
  );

  // Indexes over columns added above, rather than in schema.sql. That file is
  // applied first, and would be indexing a column that does not exist yet on
  // any database predating the migration that adds it.
  await db.exec('CREATE INDEX IF NOT EXISTS idx_persons_household ON persons(household_id)');
  await db.exec('CREATE INDEX IF NOT EXISTS idx_accounts_household ON accounts(household_id)');
  await db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower
       ON users (lower(email)) WHERE email IS NOT NULL`
  );

  return notes;
}

// linkPeopleToTheirLogins is exported for the tests: `run` only calls it the
// once, when the column is first added, which is right — a reboot must not
// re-link someone who deliberately said they were nobody in particular.
module.exports = { run, linkPeopleToTheirLogins };
