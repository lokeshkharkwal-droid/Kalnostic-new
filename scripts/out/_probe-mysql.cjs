const mysql = require('mysql2/promise');
(async () => {
  const pwds = ['mkb@123!', 'Lokesh@123', '', 'root', '123456', 'Lokesh@123!'];
  for (const pw of pwds) {
    let c;
    try {
      c = await mysql.createConnection({ host: 'localhost', port: 3306, user: 'root', password: pw });
    } catch (e) {
      console.log(`pw ${pw ? '***' : '(empty)'}: FAIL ${e.code || e.message}`);
      continue;
    }
    try {
      const [dbs] = await c.query('SHOW DATABASES');
      const names = dbs.map((r) => Object.values(r)[0]).filter(
        (d) => !['information_schema', 'mysql', 'performance_schema', 'sys'].includes(d),
      );
      const hits = [];
      for (const db of names) {
        const [rows] = await c.query(
          "SELECT table_name FROM information_schema.tables WHERE table_schema=? AND table_name IN ('lab_test','lab_master_codes','business_info')",
          [db],
        );
        if (rows.length) {
          const tabs = rows.map((r) => r.table_name || r.TABLE_NAME);
          const counts = {};
          for (const t of tabs) {
            const [n] = await c.query(`SELECT COUNT(*) AS n FROM \`${db}\`.\`${t}\``);
            counts[t] = n[0].n;
          }
          hits.push({ db, tables: counts });
        }
      }
      console.log('WORKING PASSWORD: ' + (pw ? JSON.stringify(pw) : '(empty)'));
      console.log('databases: ' + names.join(', '));
      console.log('hits: ' + JSON.stringify(hits, null, 2));
      await c.end();
      return;
    } catch (e) {
      console.log(`pw ${pw ? '***' : '(empty)'}: connected but query failed ${e.code || e.message}`);
      await c.end();
    }
  }
  console.log('No working password found among candidates.');
})();
