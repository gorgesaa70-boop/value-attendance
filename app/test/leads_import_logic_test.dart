import 'dart:convert';
import 'dart:math';
import 'dart:typed_data';

import 'package:archive/archive.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jph_real_estate_hr/jph/pages/leads/leads_import.dart' show readCsv, readXlsx;
import 'package:jph_real_estate_hr/jph/pages/leads/leads_import_logic.dart';

/// a real .xlsx (zip of XML) with shared strings, an inline string and numbers — what Excel / Google Sheets save
Uint8List xlsx(List<List<Object>> rows) {
  final shared = <String>[];
  String col(int i) => String.fromCharCode(65 + i);
  final sheet = StringBuffer('<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>');
  for (var r = 0; r < rows.length; r++) {
    sheet.write('<row r="${r + 1}">');
    for (var c = 0; c < rows[r].length; c++) {
      final v = rows[r][c];
      final ref = '${col(c)}${r + 1}';
      if (v is num) {
        sheet.write('<c r="$ref"><v>$v</v></c>');
      } else if (c == 0 && r == 2) {
        sheet.write('<c r="$ref" t="inlineStr"><is><t>$v</t></is></c>');
      } else {
        shared.add('$v');
        sheet.write('<c r="$ref" t="s"><v>${shared.length - 1}</v></c>');
      }
    }
    sheet.write('</row>');
  }
  sheet.write('</sheetData></worksheet>');
  final sst = '<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      '${shared.map((s) => '<si><t>${s.replaceAll('&', '&amp;')}</t></si>').join()}</sst>';
  final a = Archive()
    ..addFile(ArchiveFile.bytes('xl/worksheets/sheet1.xml', utf8.encode(sheet.toString())))
    ..addFile(ArchiveFile.bytes('xl/sharedStrings.xml', utf8.encode(sst)));
  return Uint8List.fromList(ZipEncoder().encode(a));
}

void main() {
  test('Arabic and English headers, any spelling, any order', () {
    expect(guessMapping(['الاسم', 'رقم الموبايل', 'الإيميل', 'المشروع']), ['fullName', 'phone', 'email', 'project']);
    expect(guessMapping(['Project Name', 'Mobile Number', 'Full Name', 'Notes']), ['project', 'phone', 'fullName', 'notes']);
    expect(guessMapping(['الإسم:', 'الهاتف*', 'المصدر', 'الميزانية']), ['fullName', 'phone', 'channel', 'budget']);
    expect(guessMapping(['Name', 'Phone', 'Phone 2', 'whatsapp']), ['fullName', 'phone', 'phone2', ''], reason: 'a field goes to the first column only');
    expect(guessMapping(['كود', 'تاريخ']), ['', '']);
    expect(missingRequired(['fullName', '']), ['الموبايل']);
    expect(missingRequired(['phone', 'fullName']), isEmpty);
  });

  test('rows: by the mapping, with their sheet row numbers; missing optional cells left out; empty lines skipped', () {
    final table = [
      ['Mobile', 'Ignored', 'Name', 'Email'],
      ['01011112222', 'x', 'أحمد', ''],
      ['', '', '', ''],
      ['01033334444', '', 'Sara', 'sara@x.test'],
      ['', '', '', ''],
    ];
    final b = buildImportRows(table, ['phone', '', 'fullName', 'email']);
    expect(b.rows, [
      {'rowNo': 2, 'phone': '01011112222', 'fullName': 'أحمد'},
      {'rowNo': 4, 'phone': '01033334444', 'fullName': 'Sara', 'email': 'sara@x.test'},
    ]);
    expect(b.emptyLines, 1, reason: 'the trailing empty line is not counted');
  });

  test('a real .xlsx: shared and inline strings, a phone saved as a number (the lost 0 is restored by the server)', () {
    final t = readXlsx(xlsx([
      ['الاسم', 'الموبايل', 'المشروع'],
      ['محمد علي', 1012345678, 'برج الأمل'],
      ['Inline Name', '01098765432', 'يتحدد بعد المكالمة'],
    ]));
    final rows = buildImportRows(t, guessMapping(t.first)).rows;
    expect(rows[0], {'rowNo': 2, 'fullName': 'محمد علي', 'phone': '1012345678', 'project': 'برج الأمل'});
    expect(rows[1]['fullName'], 'Inline Name');
    expect(rows[1]['project'], 'يتحدد بعد المكالمة');
    expect(projectValues(rows), ['برج الأمل', 'يتحدد بعد المكالمة']);
  });

  test('CSV: UTF-8 with BOM, quotes, commas inside quotes, CRLF; tab and semicolon separators', () {
    final csv = Uint8List.fromList(utf8.encode('﻿name,phone,notes\r\n"Ali, Jr",01011112222,"said ""yes"""\r\nمنى,01022223333,\r\n'));
    final t = readCsv(csv);
    expect(t[1], ['Ali, Jr', '01011112222', 'said "yes"']);
    expect(buildImportRows(t, guessMapping(t.first)).rows.last, {'rowNo': 3, 'fullName': 'منى', 'phone': '01022223333'});
    expect(readCsv(Uint8List.fromList(utf8.encode('الاسم\tالموبايل\nا ب\t0101\n')))[1], ['ا ب', '0101']);
    expect(readCsv(Uint8List.fromList(utf8.encode('name;phone\nx;1\n')))[1], ['x', '1']);
  });

  test('large files go in parts of 250, each with its own key (made once)', () {
    final rows = List.generate(1001, (i) => {'rowNo': i + 2});
    final parts = chunks(rows);
    expect(parts.map((p) => p.length).toList(), [250, 250, 250, 250, 1]);
    expect(parts.expand((p) => p).length, 1001);
    final keys = List.generate(5, (_) => newImportKey(Random(1)));
    expect(keys.every((k) => RegExp(r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$').hasMatch(k)), isTrue);
    expect({newImportKey(), newImportKey(), newImportKey()}.length, 3);
  });

  test('the summary adds every part and keeps every row that was not added', () {
    final s = ImportSummary()
      ..add({'newLeads': 2, 'duplicates': 1, 'skipped': 0, 'rejected': 1, 'rows': [
        {'row': 2, 'status': 'new'}, {'row': 3, 'status': 'new'}, {'row': 4, 'status': 'duplicate'},
        {'row': 5, 'status': 'rejected', 'reason': 'الاسم فاضي'}], 'unknownProjects': [{'value': 'X', 'rows': 1}]})
      ..add({'newLeads': 0, 'duplicates': 0, 'skipped': 1, 'rejected': 1, 'rows': [
        {'row': 252, 'status': 'skipped', 'reason': 'الرقم متكرر في الملف'}, {'row': 253, 'status': 'rejected', 'reason': 'x'}],
        'unknownProjects': [{'value': 'X', 'rows': 2}]});
    expect([s.newLeads, s.duplicates, s.skipped, s.rejected, s.added, s.total], [2, 1, 1, 2, 3, 6]);
    expect(s.problems.map((r) => r['row']), [5, 252, 253]);
    expect(s.unknownProjects, {'X': 3});
  });
}
