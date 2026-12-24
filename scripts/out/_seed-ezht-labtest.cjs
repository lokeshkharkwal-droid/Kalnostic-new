const mysql = require('mysql2/promise');

// A deliberately RICH sample_meta exercising easy / moderate / hard mapping paths.
const sampleMeta = [
  {
    name: 'Serum',
    method: 'Enzymatic',
    sample_type: 'Blood',
    vial_type: 'SST Gel Tube',
    transport_temperature: '2-8 C',
    stability: '7 days refrigerated',
    instruction: 'Fasting 8-12 hours required',
    special_handling: 'Protect from light',
    light_protection: '1',
    result_interpretation: '<p>Elevated fasting glucose suggests <b>impaired glucose tolerance</b> or diabetes.</p>',
    sample_note: '<p>Centrifuge within <b>30 minutes</b> of collection</p>',
    sample_reference: '<p>Internal ref sheet <i>A-12</i></p>',
    sample_comment: '<p>Handle with <b>care</b></p>',
    rejection_criteria: 'Haemolysed samples rejected',
    results: [
      {
        // plain numeric range (both values) + gender split + weeks age unit
        name: 'Glucose Fasting',
        unit: 'mg/dL',
        unit_type: 'Conventional',
        result_options: [],
        notes: '<p>Measured by <i>hexokinase</i> method</p>',
        formula: '',
        value: '',
        group_name: 'Glucose Studies',
        references: [
          { gender: 'Male', unit: 'mmol/L', age_range_min: '18', age_range_min_type: 'Years', age_range_max: '60', age_range_max_type: 'Years', range_value_min: '70', range_value_min_option: '', range_value_max: '100', range_value_max_option: '-', display_reference_range: '70 - 100', reference_style_option: 'red_bold', notes: 'Desirable' },
          { gender: 'Female', age_range_min: '0', age_range_min_type: 'Days', age_range_max: '2', age_range_max_type: 'Weeks', range_value_min: '60', range_value_max: '90', range_value_max_option: '-', reference_style_option: 'bold' },
        ],
        critical_references: [{ range_value_min: '40', range_value_max: '400' }],
      },
      {
        // "below" value via max_option "<" (0..5.6); age "all" -> 0..120
        name: 'HbA1c',
        unit: '%',
        unit_type: 'Both',
        result_options: [],
        formula: '',
        references: [
          { gender: 'Both', age_range_min_type: 'All', age_range_max_type: 'All', range_value_max: '5.6', range_value_max_option: '<', display_reference_range: '< 5.6' },
        ],
      },
      {
        // no references -> basic-range fallback from result lower/upper; formula dropped
        name: 'Estimated Mean Blood Glucose',
        unit: 'mg/dL',
        formula: '28.7 * HbA1c - 46.7',
        lower_limit: '70',
        upper_limit: '126',
        references: [],
      },
      {
        name: 'Dengue NS1 Antigen',
        unit: '',
        unit_type: 'Both',
        result_options: ['Positive', 'Negative', 'Equivocal'],
        references: [
          { gender: 'Both', display_reference_range: 'Negative', reference_style_option: 'red_bold' },
        ],
      },
      {
        // "above" value via min_option ">" (10..open); "above" age via age_range_option ">"
        name: 'Cortisol AM/PM Ratio',
        unit: 'ratio',
        references: [
          { gender: 'Both', age_range_min: '18', age_range_min_type: 'Years', age_range_option: '>', range_value_min: '10', range_value_min_option: '>', display_reference_range: '> 10' },
        ],
      },
      {
        // text operator -> display only, no numeric bound
        name: 'Vitamin D (25-OH)',
        unit: 'ng/mL',
        references: [
          { gender: 'Both', range_value_min_option: 'text', display_range: 'Deficiency: <20; Sufficiency: >30' },
        ],
      },
      {
        // age categories (client #1) in gender_option: Adult / Child / Newborn
        name: 'Hemoglobin',
        unit: 'g/dL',
        references: [
          { gender: 'Both', gender_option: 'Adult', age_range_min: '20', age_range_min_type: 'Years', age_range_max: '70', age_range_max_type: 'Years', range_value_min: '13', range_value_max: '17', range_value_max_option: '-' },
          { gender: 'Both', gender_option: 'Child', range_value_min: '11', range_value_max: '14', range_value_max_option: '-' },
          { gender: 'Both', gender_option: 'Newborn', range_value_min: '14', range_value_max: '22', range_value_max_option: '-' },
        ],
      },
      {
        // overlap (client #7): 2nd range overlaps the 1st on age -> skipped.
        // display_range wins over display_reference_range (client #5).
        name: 'Platelet Count',
        unit: '10^3/uL',
        references: [
          { gender: 'Both', age_range_min: '1', age_range_min_type: 'Years', age_range_max: '10', age_range_max_type: 'Years', range_value_min: '150', range_value_max: '400', range_value_max_option: '-', display_range: '150-400', display_reference_range: 'SHOULD-NOT-WIN' },
          { gender: 'Both', age_range_min: '5', age_range_min_type: 'Years', age_range_max: '20', age_range_max_type: 'Years', range_value_min: '140', range_value_max: '450', range_value_max_option: '-' },
        ],
      },
      {
        // mixed (client #8): a numeric range AND a qualitative value on one parameter
        name: 'Occult Blood',
        unit: 'mg/dL',
        references: [
          { gender: 'Both', range_value_min: '0', range_value_max: '2', range_value_max_option: '-', notes: 'Within normal limits' },
          { gender: 'Both', display_range: 'Negative', notes: 'No blood detected' },
        ],
      },
    ],
  },
  {
    name: 'Urine',
    method: 'Dipstick',
    sample_type: 'Urine',
    vial_type: 'Sterile Container',
    results: [
      { name: 'Urine Protein', unit: 'mg/dL', result_options: ['Nil', 'Trace', '1+', '2+'], references: [{ gender: 'Both', display_reference_range: 'Nil' }] },
    ],
  },
];

(async () => {
  const c = await mysql.createConnection({
    host: 'localhost', port: 3306, user: 'root', password: 'Lokesh@123',
    database: 'ezhealthtrackv2_business3',
  });
  const TENANT_ID = 999999;
  const CODE = 'EZHTMIG-001';

  // This legacy table has several NOT-NULL columns with no default; relax strict
  // mode so our partial INSERT gets implicit defaults (0 / '') for them.
  await c.query("SET SESSION sql_mode = ''");

  // Idempotent: remove any prior seed for a clean re-run.
  await c.query('DELETE FROM lab_test WHERE tenant_id = ? AND code = ?', [TENANT_ID, CODE]);

  const [res] = await c.query(
    `INSERT INTO lab_test
       (name, code, aka, primary_category, department_id, price_min, price_max, price_msrp, price_original, franchise_price,
        completion_time_min, completion_time_min_type, completion_time_max, completion_time_max_type,
        technical_info, patient_info, lonic_code, tenant, sample_meta, created_on, created_by, status,
        tenant_id, item_type, is_public, tags, is_dummy, disable_discount)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NOW(),?,?,?,?,?,?,?,?)`,
    [
      'EZHT Migration Test - Fasting Glucose Panel', CODE, 'EZMT Panel', 'Biochemistry', 1,
      '150', '300', '250', '280', '200',
      '1', 'Days', '2', 'Weeks',
      '<p>Run on automated chemistry analyzer</p>', '<p>Fasting 8-12h required before sample</p>',
      '2345-7', String(TENANT_ID), JSON.stringify(sampleMeta), 1, 1,
      TENANT_ID, 'diagnostic', 1, 'diabetes,glucose,metabolic', 0, 1,
    ],
  );
  console.log('SEEDED lab_test id=' + res.insertId + ' tenant_id=' + TENANT_ID + ' code=' + CODE);
  await c.end();
})().catch((e) => { console.error(e); process.exit(1); });
