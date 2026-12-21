import { TABLE_DOMAIN, type Domain } from '../db-domains.ts';

/**
 * R2 file records in the 4-database split (decision 2026-12-11): DOMAIN-LOCAL FILE REGISTRY.
 *
 * file_objects / file_purge_log exist in every database, and each file record lives in exactly ONE of them: the
 * database that owns the business table its category links to. A receipt photo's record is in finance next to
 * cash_receipts, a lead attachment's in crm, a project image's in realestate, an employee photo's in core. The bytes
 * stay in the one R2 bucket (keys are server-made UUIDs: no clash between databases).
 *
 * Why not one registry in core: 091 links a file to its row INSIDE the row's transaction (ref_count 0 → 1 under the
 * file row's lock, only a verified file of the same category; unlink releases it; a protected file is never purged and
 * a file is never detached while file_is_referenced() still finds its row). Across two databases every one of those
 * checks becomes "eventually": a finance row could commit pointing at a file core has not linked yet, and the purge
 * path could release it in between. Domain-local keeps every 091 invariant transactional and unchanged.
 * Why not a copy of the registry in each database: a file is linked to at most ONE row (ref_count is 0 or 1, 091) of
 * ONE category whose table belongs to ONE database — there is no shared attachment to copy, and copies would need a
 * sync whose only effect is new ways to disagree.
 *
 * This map mirrors file_is_referenced() of 091 (category → table.column); test/split-files.test.ts checks it against
 * the function in the database, so a new category cannot be added without a home.
 */
export const FILE_TABLE: Readonly<Record<string, { table: string; column: string }>> = {
  employee_photo: { table: 'employees', column: 'photo_file_id' },
  employee_document: { table: 'employee_documents', column: 'content_file_id' },
  attendance_selfie: { table: 'attendance_selfies', column: 'image_file_id' },
  advance_attachment: { table: 'advance_requests', column: 'attachment_file_id' },
  receipt_attachment: { table: 'cash_receipts', column: 'attachment_file_id' },
  expense_attachment: { table: 'cash_expenses', column: 'attachment_file_id' },
  cash_attachment: { table: 'cash_attachments', column: 'attachment_file_id' },
  adjustment_attachment: { table: 'salary_adjustments', column: 'attachment_file_id' },
  unit_sale_attachment: { table: 'unit_sales', column: 'attachment_file_id' },
  lead_attachment: { table: 'lead_attachments', column: 'data_file_id' },
  unit_file: { table: 'ex_unit_files', column: 'data_file_id' },
  marketing_company_file: { table: 'marketing_company_files', column: 'data_file_id' },
  project_image: { table: 'project_images', column: 'data_file_id' },
  developer_image: { table: 'developer_images', column: 'data_file_id' },
  listing_photo: { table: 'brokerage_listing_photos', column: 'data_file_id' },
  company_logo: { table: 'company_assets', column: 'data_file_id' },
  // 125 (R2-only storage): wallet receipts, project-form images, app-document images
  wallet_attachment: { table: 'wallet_attachments', column: 'content_file_id' },
  form_image: { table: 'project_form_images', column: 'file_id' },
  doc_image: { table: 'app_doc_images', column: 'file_id' },
};

/** category → the database that holds its file records */
export const FILE_DOMAIN: Readonly<Record<string, Domain>> = Object.fromEntries(Object.entries(FILE_TABLE).map(([c, { table }]) => {
  const d = TABLE_DOMAIN.get(table);
  if (!d) throw new Error(`file-domains: ${c} links to ${table}, which has no domain`);
  return [c, d];
}));

export function fileDomain(category: string): Domain {
  const d = FILE_DOMAIN[category];
  if (!d) throw new Error(`unknown file category ${category}`);
  return d;
}

/** the categories whose records live in `d` (the split layout installs a guard that refuses any other) */
export const categoriesOf = (d: Domain) => Object.keys(FILE_DOMAIN).filter((c) => FILE_DOMAIN[c] === d).sort();

/** the tables of the per-database file registry */
export const FILE_REGISTRY_TABLES = ['file_objects', 'file_purge_log'] as const;
