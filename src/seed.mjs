import bcrypt from "bcryptjs";

export async function ensureSeed(pool) {
  const existing = await pool.query(`SELECT id FROM settings LIMIT 1`);
  if (existing.rows.length) return { seeded: false };

  const phone = process.env.SEED_OWNER_PHONE || "9820011420";
  const password = process.env.SEED_OWNER_PASSWORD || "1142";
  const name = process.env.SEED_OWNER_NAME || "Karthik Murugan";
  const passwordHash = await bcrypt.hash(password, 10);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const settings = await client.query(
      `INSERT INTO settings (auto_approve_below, variance_alert, auditor_can_file_findings, schedules)
       VALUES (500, 200, true, $1::jsonb)
       RETURNING id`,
      [JSON.stringify([{ name: "Daily sales register", cadence: "Every day 22:00 IST" }])],
    );
    const settingsId = settings.rows[0].id;
    await client.query(
      `INSERT INTO outlets (settings_id, name, code, brand) VALUES ($1, 'Whitefield', 'WFD', 'iocl'), ($1, 'T. Nagar', 'TNG', NULL)`,
      [settingsId],
    );
    await client.query(
      `INSERT INTO users (
         settings_id, outlet_id, role, name, phone, email, password_hash, designation, active
       ) VALUES ($1, NULL, 'owner', $2, $3, $4, $5, 'Dealer', true)`,
      [settingsId, name, phone, "karthik.murugan@murugan.petroz.in", passwordHash],
    );
    await client.query("COMMIT");
    return { seeded: true };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function ensureSuperAdmin(pool) {
  const existing = await pool.query(`SELECT id FROM users WHERE role = 'super_admin' LIMIT 1`);
  if (existing.rows.length) return { seeded: false };

  const phone = process.env.SEED_SUPER_PHONE || "7558118534";
  const password = process.env.SEED_SUPER_PASSWORD || "1234";
  const name = process.env.SEED_SUPER_NAME || "Super admin";
  const passwordHash = await bcrypt.hash(password, 10);
  await pool.query(
    `INSERT INTO users (
       settings_id, outlet_id, role, name, phone, email, password_hash, designation, active
     ) VALUES (NULL, NULL, 'super_admin', $1, $2, $3, $4, 'Super admin', true)`,
    [name, phone, "admin@petroz.in", passwordHash],
  );
  return { seeded: true };
}

export async function ensureAttendanceUser(pool) {
  const existing = await pool.query(`SELECT id FROM users WHERE role = 'attendance' LIMIT 1`);
  if (existing.rows.length) return { seeded: false };

  const phone = process.env.SEED_ATTENDANCE_PHONE || "9800011420";
  const password = process.env.SEED_ATTENDANCE_PASSWORD || "1142";
  const name = process.env.SEED_ATTENDANCE_NAME || "Attendance";
  const businessType = process.env.SEED_ATTENDANCE_BUSINESS_TYPE || "IT Software";
  const businessName = process.env.SEED_ATTENDANCE_BUSINESS_NAME || "Attendance Demo";
  const officeAddress = process.env.SEED_ATTENDANCE_OFFICE_ADDRESS || "Demo office address";
  const passwordHash = await bcrypt.hash(password, 10);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const settings = await client.query(
      `INSERT INTO settings (
         auto_approve_below, variance_alert, business_type, business_name, office_address, tenant_kind
       ) VALUES (500, 200, $1, $2, $3, 'attendance_business')
       RETURNING id`,
      [businessType, businessName, officeAddress],
    );
    const settingsId = settings.rows[0].id;
    await client.query(
      `INSERT INTO outlets (settings_id, name, code, address, business_type)
       VALUES ($1, $2, 'ATTNDEMO', $3, $4)`,
      [settingsId, businessName, officeAddress, businessType],
    );
    await client.query(
      `INSERT INTO users (
         settings_id, outlet_id, role, name, phone, email, password_hash, designation, active
       ) VALUES ($1, NULL, 'attendance', $2, $3, $4, $5, 'Attendance', true)`,
      [settingsId, name, phone, "attendance@petroz.in", passwordHash],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  return { seeded: true };
}
