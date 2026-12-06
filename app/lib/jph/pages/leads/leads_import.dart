import 'dart:convert';
import 'dart:typed_data';

import 'package:archive/archive.dart';
import 'package:flutter/material.dart';

import 'leads_import_page.dart';

/// استيراد ليدز من ملف إكسيل (.xlsx) أو CSV: the import page (leads_import_page.dart — preview, column mapping, every
/// row's outcome and reason, «هيتحدد بعد المكالمة», safe retries). Returns true when the leads list should reload.
Future<bool> importLeads(BuildContext context, bool isDark, Map<String, dynamic> meta) async {
  await Navigator.push<bool>(context, MaterialPageRoute(builder: (_) => LeadsImportPage(meta: meta)));
  return true;
}

/// CSV / tab-separated (pasted from Excel), UTF-8 (with or without BOM) — quotes handled
List<List<String>> readCsv(Uint8List bytes) {
  var s = utf8.decode(bytes, allowMalformed: true);
  if (s.startsWith('﻿')) s = s.substring(1);
  final sep = s.split('\n').first.contains('\t') ? '\t' : s.split('\n').first.contains(';') && !s.split('\n').first.contains(',') ? ';' : ',';
  final rows = <List<String>>[];
  var row = <String>[], cell = StringBuffer();
  var quoted = false;
  for (var i = 0; i < s.length; i++) {
    final ch = s[i];
    if (quoted) {
      if (ch == '"') {
        if (i + 1 < s.length && s[i + 1] == '"') {
          cell.write('"');
          i++;
        } else {
          quoted = false;
        }
      } else {
        cell.write(ch);
      }
    } else if (ch == '"') {
      quoted = true;
    } else if (ch == sep) {
      row.add(cell.toString());
      cell = StringBuffer();
    } else if (ch == '\n' || ch == '\r') {
      if (ch == '\r' && i + 1 < s.length && s[i + 1] == '\n') i++;
      row.add(cell.toString());
      rows.add(row);
      row = <String>[];
      cell = StringBuffer();
    } else {
      cell.write(ch);
    }
  }
  if (cell.isNotEmpty || row.isNotEmpty) {
    row.add(cell.toString());
    rows.add(row);
  }
  return rows;
}

/// the first sheet of an .xlsx (a zip of XML): shared strings + inline strings + numbers
List<List<String>> readXlsx(Uint8List bytes) {
  final zip = ZipDecoder().decodeBytes(bytes);
  String? text(String name) {
    for (final f in zip.files) {
      if (f.name == name) return utf8.decode(f.content as List<int>, allowMalformed: true);
    }
    return null;
  }

  String unescape(String v) => v
      .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'")
      .replaceAllMapped(RegExp(r'&#(x?[0-9a-fA-F]+);'), (m) {
        final c = m[1]!;
        return String.fromCharCode(c.startsWith('x') ? int.parse(c.substring(1), radix: 16) : int.parse(c));
      }).replaceAll('&amp;', '&');
  String joinT(String xml) => RegExp(r'<t(?:\s[^>]*)?>([\s\S]*?)</t>').allMatches(xml).map((m) => unescape(m[1]!)).join();

  final shared = <String>[];
  final ss = text('xl/sharedStrings.xml');
  if (ss != null) {
    for (final m in RegExp(r'<si>([\s\S]*?)</si>').allMatches(ss)) {
      shared.add(joinT(m[1]!));
    }
  }
  // the first sheet named in the workbook (usually sheet1.xml)
  var sheetPath = 'xl/worksheets/sheet1.xml';
  if (text(sheetPath) == null) {
    final any = zip.files.map((f) => f.name).where((n) => n.startsWith('xl/worksheets/sheet') && n.endsWith('.xml')).toList()..sort();
    if (any.isEmpty) return [];
    sheetPath = any.first;
  }
  final sheet = text(sheetPath)!;
  int col(String ref) {
    var n = 0;
    for (final c in ref.replaceAll(RegExp(r'\d'), '').codeUnits) {
      n = n * 26 + (c - 64);
    }
    return n - 1;
  }

  final rows = <List<String>>[];
  for (final r in RegExp(r'<row[^>]*>([\s\S]*?)</row>').allMatches(sheet)) {
    final row = <String>[];
    for (final c in RegExp(r'<c\s([^>]*?)(?:/>|>([\s\S]*?)</c>)').allMatches(r[1]!)) {
      final attrs = c[1]!, body = c[2] ?? '';
      final ref = RegExp(r'r="([A-Z]+)\d+"').firstMatch(attrs)?[1];
      final type = RegExp(r't="(\w+)"').firstMatch(attrs)?[1] ?? '';
      final v = RegExp(r'<v>([\s\S]*?)</v>').firstMatch(body)?[1];
      String value;
      if (type == 's') {
        final i = int.tryParse(v ?? '') ?? -1;
        value = i >= 0 && i < shared.length ? shared[i] : '';
      } else if (type == 'inlineStr') {
        value = joinT(body);
      } else {
        value = unescape(v ?? '');
        // numbers like 1.0123456789E9 (a phone saved as a number)
        final d = double.tryParse(value);
        if (d != null && value.contains(RegExp('[Ee.]')) && d == d.roundToDouble() && d.abs() < 1e15) value = d.toStringAsFixed(0);
      }
      final at = ref == null ? row.length : col(ref);
      while (row.length < at) {
        row.add('');
      }
      row.add(value);
    }
    rows.add(row);
  }
  return rows;
}
