/**
 * Notification categories for «إعدادات الإشعارات» (2026-11-26) — built from the notification types the API already sends.
 * A preference can only SUPPRESS a category for its owner; it never adds a recipient (who receives what is decided by the
 * sending code, from permissions and team records). Types outside every category are always delivered.
 */
export const CATEGORIES = ['unauthorized_exit', 'outings', 'requests', 'lateness_absence', 'attendance', 'finance', 'announcements'] as const;
export type Category = typeof CATEGORIES[number];

export const CATEGORY_AR: Record<Category, string> = {
  unauthorized_exit: 'تنبيهات الخروج بدون إذن',
  outings: 'طلبات المعاينة وإذن الساعات',
  requests: 'طلبات الإجازة والأذونات',
  lateness_absence: 'التأخير والغياب',
  attendance: 'الحضور والانصراف',
  finance: 'الإشعارات المالية',
  announcements: 'الإعلانات الإدارية وتنبيهات الأمان',
};

/**
 * 2026-12-08 (owner): no notification is mandatory any more — every person may turn off any category, whatever their
 * role. The only type outside every category is the payment code (`payout_otp`): it is not an alert but the code the
 * recipient shows so a payment to them can be confirmed (turning it off would block receiving the money).
 */
export const MANDATORY_TYPES = new Set(['payout_otp']);

const EXACT: Record<string, Category> = {
  unauthorized_exit: 'unauthorized_exit',
  // 2026-12-08: formerly always delivered — now each follows its category
  unauthorized_exit_self: 'unauthorized_exit', security_alert: 'announcements',
  manager_call: 'attendance', tracking_phone_off: 'attendance', checkin_other_phone: 'attendance',
  not_checked_in: 'lateness_absence', checkin_reminder: 'lateness_absence', not_checked_out: 'lateness_absence',
  checkout_reminder: 'lateness_absence', absence_threshold_reached: 'lateness_absence',
  back_in_office: 'attendance', tracking_stopped: 'attendance', tracking_weak_gps: 'attendance',
  offline_attendance: 'attendance', attendance_corrected: 'attendance',
  payroll_batch: 'finance', cash: 'finance',
  message: 'announcements',
};
const PREFIX: [string, Category][] = [
  ['outing_', 'outings'], ['request_', 'requests'],
  ['payout_', 'finance'], ['advance_', 'finance'], ['cash_', 'finance'], ['finance_', 'finance'], ['commission_', 'finance'],
  ['exclusive_payment', 'finance'], ['exclusive_refund', 'finance'], ['brokerage_', 'finance'], ['unauthorized_exit_deduction', 'finance'],
];

/** The category of a notification type (null = not a category: always delivered). */
export function categoryOf(type: string): Category | null {
  if (MANDATORY_TYPES.has(type)) return null;
  if (EXACT[type]) return EXACT[type];
  for (const [p, c] of PREFIX) if (type.startsWith(p)) return c;
  return null;
}

