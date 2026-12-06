import 'dart:math';

/// استيراد الليدز — the parts with no screen: which file column is which field, the rows sent to the API, the chunks
/// and their keys, and the summary. (The API, api/src/modules/leads-import.ts, decides each row's outcome.)

/// the fields a column can be mapped to ('' = not imported)
const importFields = <String, String>{
  'fullName': 'الاسم',
  'phone': 'الموبايل',
  'phone2': 'موبايل 2',
  'email': 'الإيميل',
  'budget': 'الميزانية',
  'project': 'المشروع',
  'channel': 'القناة',
  'notes': 'ملاحظات',
};
const requiredImportFields = ['fullName', 'phone'];

/// «هيتحدد بعد المكالمة» as a value of the project choice (the API's own word for it)
const projectLater = 'later';

/// the rows of one request (the API takes up to 1000; smaller requests finish well inside the server's time limit)
const importChunkSize = 250;
const maxImportRows = 5000;

/// a header as typed: case, spaces, «:» «*», tatweel and the usual Arabic letter forms ignored
String headerKey(String v) => v
    .toLowerCase()
    .replaceAll(RegExp(r'[:*_\-.()]'), ' ')
    .replaceAll('ـ', '')
    .replaceAll(RegExp('[أإآٱ]'), 'ا')
    .replaceAll('ى', 'ي')
    .replaceAll('ة', 'ه')
    .replaceAll(RegExp(r'[ً-ْ]'), '')
    .replaceAll(RegExp(r'\s+'), ' ')
    .trim();

final Map<String, String> _aliases = {
  for (final e in <String, List<String>>{
    'fullName': ['الاسم', 'اسم', 'اسم العميل', 'العميل', 'الاسم بالكامل', 'الاسم الكامل', 'name', 'full name', 'client', 'client name', 'customer', 'customer name', 'lead name'],
    'phone': ['الموبايل', 'موبايل', 'الرقم', 'رقم', 'رقم الموبايل', 'رقم التليفون', 'التليفون', 'تليفون', 'الهاتف', 'رقم الهاتف', 'جوال', 'واتساب', 'رقم الواتساب',
      'mobile', 'phone', 'phone number', 'mobile number', 'tel', 'telephone', 'whatsapp', 'number'],
    'phone2': ['موبايل 2', 'موبايل2', 'رقم تاني', 'رقم اخر', 'رقم اضافي', 'تليفون 2', 'الهاتف 2', 'mobile 2', 'mobile2', 'phone 2', 'phone2', 'second phone', 'other phone', 'alt phone'],
    'email': ['الايميل', 'ايميل', 'البريد', 'البريد الالكتروني', 'email', 'e mail', 'mail', 'email address'],
    'budget': ['الميزانيه', 'ميزانيه', 'budget', 'price range'],
    'project': ['المشروع', 'مشروع', 'اسم المشروع', 'project', 'project name', 'compound'],
    'channel': ['القناه', 'قناه', 'المصدر', 'مصدر', 'channel', 'source', 'lead source'],
    'notes': ['ملاحظات', 'ملاحظه', 'تعليق', 'تعليقات', 'notes', 'note', 'comment', 'comments', 'remarks'],
  }.entries)
    for (final a in e.value) headerKey(a): e.key,
};

/// the field a header most likely is ('' when unknown)
String guessField(String header) => _aliases[headerKey(header)] ?? '';

/// the first guess for every column; a field is given to one column only (the first that names it)
List<String> guessMapping(List<String> headers) {
  final used = <String>{};
  return [
    for (final h in headers)
      () {
        final f = guessField(h);
        if (f.isEmpty || used.contains(f)) return '';
        used.add(f);
        return f;
      }(),
  ];
}

/// what is missing for the mapping to be usable (the required fields), in Arabic
List<String> missingRequired(List<String> mapping) =>
    [for (final f in requiredImportFields) if (!mapping.contains(f)) importFields[f]!];

/// The rows for the API: [table] is the whole sheet (its first row is the headers). Each row carries its row number in
/// the sheet (the header is row 1), so a reason always points at the right line. Empty lines are left out and counted.
({List<Map<String, dynamic>> rows, int emptyLines}) buildImportRows(List<List<String>> table, List<String> mapping) {
  final rows = <Map<String, dynamic>>[];
  var empty = 0;
  for (var r = 1; r < table.length; r++) {
    final line = table[r];
    if (line.every((c) => c.trim().isEmpty)) {
      empty++;
      continue;
    }
    final m = <String, dynamic>{'rowNo': r + 1};
    for (var i = 0; i < mapping.length && i < line.length; i++) {
      final f = mapping[i], v = line[i].trim();
      if (f.isEmpty || v.isEmpty) continue;
      // two columns mapped to notes: both are kept
      m[f] = m[f] == null ? v : '${m[f]} — $v';
    }
    rows.add(m);
  }
  // trailing empty lines are not «lines» the user wrote
  var trailing = 0;
  for (var r = table.length - 1; r >= 1 && table[r].every((c) => c.trim().isEmpty); r--) {
    trailing++;
  }
  return (rows: rows, emptyLines: empty - trailing);
}

/// the distinct project values of the rows (to show which ones the system does not know)
List<String> projectValues(List<Map<String, dynamic>> rows) {
  final seen = <String, String>{};
  for (final r in rows) {
    final v = '${r['project'] ?? ''}'.trim();
    if (v.isNotEmpty) seen.putIfAbsent(headerKey(v), () => v);
  }
  return seen.values.toList();
}

List<List<T>> chunks<T>(List<T> all, [int size = importChunkSize]) =>
    [for (var i = 0; i < all.length; i += size) all.sublist(i, min(i + size, all.length))];

/// a random (version 4) UUID — the key of one import request, made once and reused by its retries
String newImportKey([Random? rnd]) {
  final r = rnd ?? Random.secure();
  final b = List<int>.generate(16, (_) => r.nextInt(256));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  final h = b.map((x) => x.toRadixString(16).padLeft(2, '0')).join();
  return '${h.substring(0, 8)}-${h.substring(8, 12)}-${h.substring(12, 16)}-${h.substring(16, 20)}-${h.substring(20)}';
}

/// The outcome of a whole file (all its requests): totals and every row that was not added, with why.
class ImportSummary {
  int newLeads = 0, duplicates = 0, skipped = 0, rejected = 0;
  final List<Map<String, dynamic>> rows = [];
  final Map<String, int> unknownProjects = {};

  int get added => newLeads + duplicates;
  int get total => added + skipped + rejected;
  List<Map<String, dynamic>> get problems => rows.where((r) => r['status'] == 'skipped' || r['status'] == 'rejected').toList();

  void add(Map<String, dynamic> r) {
    newLeads += (r['newLeads'] as num?)?.toInt() ?? 0;
    duplicates += (r['duplicates'] as num?)?.toInt() ?? 0;
    skipped += (r['skipped'] as num?)?.toInt() ?? 0;
    rejected += (r['rejected'] as num?)?.toInt() ?? 0;
    for (final x in (r['rows'] as List?) ?? const []) {
      if (x is Map) rows.add(x.cast<String, dynamic>());
    }
    for (final u in (r['unknownProjects'] as List?) ?? const []) {
      if (u is Map) unknownProjects.update('${u['value']}', (n) => n + ((u['rows'] as num?)?.toInt() ?? 1), ifAbsent: () => (u['rows'] as num?)?.toInt() ?? 1);
    }
  }
}
