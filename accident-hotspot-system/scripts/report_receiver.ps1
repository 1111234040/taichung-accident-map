<#
Minimal local receiver for community user reports.
Writes directly into SQLite table `user_report` (idempotent upsert by id).

Usage:
  powershell -ExecutionPolicy Bypass -File .\scripts\report_receiver.ps1
  powershell -ExecutionPolicy Bypass -File .\scripts\report_receiver.ps1 -DbPath ".\accidents.db" -Port 8787

Endpoints:
  GET    /api/health
  POST   /api/user-report          (JSON body, idempotent upsert)
  DELETE /api/user-report/<id>     (or DELETE /api/user-report?id=<id>)

Example:
  curl.exe -X POST http://127.0.0.1:8787/api/user-report ^
    -H "Content-Type: application/json" ^
    -d "{\"id\":\"R2001\",\"type\":\"Accident\",\"description\":\"test\",\"lat\":24.1477,\"lng\":120.6736,\"confidence\":\"Pending\",\"status\":\"Active\",\"createdAt\":\"2026-12-27T09:00:00Z\",\"deviceId\":\"dev_demo\"}"
#>
param(
  [string]$DbPath = (Join-Path (Split-Path -Parent $PSScriptRoot) 'accidents.db'),
  [int]$Port = 8787,
  [string]$Prefix = ''
)

$ErrorActionPreference = 'Stop'
if (-not $Prefix) { $Prefix = "http://127.0.0.1:$Port/" }

function Write-JsonResponse($ctx, [int]$statusCode, $obj) {
  $json = $obj | ConvertTo-Json -Depth 6 -Compress
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
  $ctx.Response.StatusCode = $statusCode
  $ctx.Response.ContentType = 'application/json; charset=utf-8'
  $ctx.Response.Headers['Access-Control-Allow-Origin'] = '*'
  $ctx.Response.Headers['Access-Control-Allow-Methods'] = 'GET,POST,DELETE,OPTIONS'
  $ctx.Response.Headers['Access-Control-Allow-Headers'] = 'Content-Type'
  $ctx.Response.ContentLength64 = $bytes.Length
  $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
  $ctx.Response.Close()
}

function Read-BodyJson($ctx) {
  $reader = New-Object System.IO.StreamReader($ctx.Request.InputStream, $ctx.Request.ContentEncoding)
  try { $text = $reader.ReadToEnd() } finally { $reader.Dispose() }
  if ([string]::IsNullOrWhiteSpace($text)) { return $null }
  return $text | ConvertFrom-Json
}

function Get-Prop($obj, [string]$name) {
  if ($null -eq $obj) { return $null }
  $p = $obj.PSObject.Properties[$name]
  if ($null -ne $p) { return $p.Value }
  return $null
}

# --- SQLite helper via winsqlite3 (Unicode path via sqlite3_open16) ---
$code = @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class URDB {
    [DllImport("winsqlite3.dll", CharSet = CharSet.Unicode, CallingConvention = CallingConvention.Cdecl)]
    public static extern int sqlite3_open16(string f, out IntPtr db);
    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)] public static extern int sqlite3_close(IntPtr db);
    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)] public static extern int sqlite3_prepare_v2(IntPtr db, byte[] sql, int nByte, out IntPtr stmt, IntPtr tail);
    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)] public static extern int sqlite3_step(IntPtr stmt);
    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)] public static extern int sqlite3_finalize(IntPtr stmt);
    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)] public static extern int sqlite3_column_count(IntPtr stmt);
    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)] public static extern IntPtr sqlite3_column_text(IntPtr stmt, int col);
    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)] public static extern IntPtr sqlite3_column_name(IntPtr stmt, int col);
    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)] public static extern IntPtr sqlite3_errmsg(IntPtr db);
    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)] public static extern int sqlite3_bind_text(IntPtr stmt, int idx, byte[] val, int n, IntPtr destructor);
    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)] public static extern int sqlite3_bind_double(IntPtr stmt, int idx, double val);
    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)] public static extern int sqlite3_reset(IntPtr stmt);
    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)] public static extern int sqlite3_clear_bindings(IntPtr stmt);
    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)] public static extern int sqlite3_changes(IntPtr db);
    static IntPtr TRANSIENT = new IntPtr(-1);
    static string U(IntPtr p){ if(p==IntPtr.Zero) return null; int n=0; while(Marshal.ReadByte(p,n)!=0) n++; byte[] b=new byte[n]; Marshal.Copy(p,b,0,n); return Encoding.UTF8.GetString(b); }
    static byte[] B(string s){ var b = Encoding.UTF8.GetBytes(s ?? ""); var z = new byte[b.Length+1]; Array.Copy(b,z,b.Length); return z; }
    public static void Exec(IntPtr db,string sql){ IntPtr s; int rc=sqlite3_prepare_v2(db,B(sql),-1,out s,IntPtr.Zero); if(rc!=0) throw new Exception("prepare rc="+rc+" err="+U(sqlite3_errmsg(db))+" sql="+sql); try{ rc=sqlite3_step(s); if(rc!=101 && rc!=100) throw new Exception("step rc="+rc+" err="+U(sqlite3_errmsg(db))+" sql="+sql); } finally{ sqlite3_finalize(s);} }
    public static List<Dictionary<string,string>> Q(IntPtr db,string sql){ IntPtr s; int rc=sqlite3_prepare_v2(db,B(sql),-1,out s,IntPtr.Zero); if(rc!=0) throw new Exception("prepare rc="+rc+" err="+U(sqlite3_errmsg(db))); var rows=new List<Dictionary<string,string>>(); int c=sqlite3_column_count(s); var names=new string[c]; for(int i=0;i<c;i++) names[i]=U(sqlite3_column_name(s,i)); try{ while(sqlite3_step(s)==100){ var r=new Dictionary<string,string>(); for(int i=0;i<c;i++) r[names[i]]=U(sqlite3_column_text(s,i)); rows.Add(r);} } finally{ sqlite3_finalize(s);} return rows; }
    static void BindText(IntPtr s,int idx,string val){ var b=Encoding.UTF8.GetBytes(val ?? ""); sqlite3_bind_text(s,idx,b,b.Length,TRANSIENT); }
    public static void EnsureSchema(IntPtr db){
        Exec(db, "CREATE TABLE IF NOT EXISTS user_report (id TEXT PRIMARY KEY NOT NULL, type TEXT NOT NULL, description TEXT, lat REAL NOT NULL, lng REAL NOT NULL, confidence TEXT NOT NULL, status TEXT NOT NULL, createdAt TEXT NOT NULL, deviceId TEXT NOT NULL)");
        var cols = Q(db, "PRAGMA table_info('user_report')");
        string latType=""; string lngType=""; string idPk="0"; bool hasId=false;
        foreach(var c in cols){ if(c["name"]=="lat") latType=(c["type"]??"").ToUpper(); if(c["name"]=="lng") lngType=(c["type"]??"").ToUpper(); if(c["name"]=="id"){ hasId=true; idPk=c["pk"]; } }
        bool need = (!hasId) || latType!="REAL" || lngType!="REAL" || idPk!="1";
        if(!need) return;
        Exec(db, "BEGIN");
        try {
            Exec(db, "ALTER TABLE user_report RENAME TO user_report__old");
            Exec(db, "CREATE TABLE user_report (id TEXT PRIMARY KEY NOT NULL, type TEXT NOT NULL, description TEXT, lat REAL NOT NULL, lng REAL NOT NULL, confidence TEXT NOT NULL, status TEXT NOT NULL, createdAt TEXT NOT NULL, deviceId TEXT NOT NULL)");
            Exec(db, "INSERT OR REPLACE INTO user_report (id,type,description,lat,lng,confidence,status,createdAt,deviceId) SELECT CAST(id AS TEXT), CAST(type AS TEXT), description, CAST(lat AS REAL), CAST(lng AS REAL), CAST(confidence AS TEXT), CAST(status AS TEXT), CAST(createdAt AS TEXT), CAST(deviceId AS TEXT) FROM user_report__old");
            Exec(db, "DROP TABLE user_report__old");
            Exec(db, "COMMIT");
        } catch { try{ Exec(db,"ROLLBACK"); } catch{} throw; }
    }
    public static bool Exists(IntPtr db, string id){
        string sql = "SELECT 1 FROM user_report WHERE id = ? LIMIT 1";
        IntPtr s; int rc=sqlite3_prepare_v2(db,B(sql),-1,out s,IntPtr.Zero); if(rc!=0) throw new Exception("prepare rc="+rc+" err="+U(sqlite3_errmsg(db)));
        try { BindText(s,1,id); return sqlite3_step(s)==100; } finally { sqlite3_finalize(s); }
    }
    public static Dictionary<string,object> Upsert(IntPtr db, string id,string type,string description,double lat,double lng,string confidence,string status,string createdAt,string deviceId){
        bool existed = Exists(db, id);
        string sql = "INSERT INTO user_report (id,type,description,lat,lng,confidence,status,createdAt,deviceId) VALUES (?,?,?,?,?,?,?,?,?) " +
                     "ON CONFLICT(id) DO UPDATE SET type=excluded.type, description=excluded.description, lat=excluded.lat, lng=excluded.lng, confidence=excluded.confidence, status=excluded.status, createdAt=excluded.createdAt, deviceId=excluded.deviceId";
        IntPtr s; int rc=sqlite3_prepare_v2(db,B(sql),-1,out s,IntPtr.Zero); if(rc!=0) throw new Exception("prepare rc="+rc+" err="+U(sqlite3_errmsg(db)));
        try {
            BindText(s,1,id); BindText(s,2,type); BindText(s,3,description ?? ""); sqlite3_bind_double(s,4,lat); sqlite3_bind_double(s,5,lng); BindText(s,6,confidence); BindText(s,7,status); BindText(s,8,createdAt); BindText(s,9,deviceId);
            rc = sqlite3_step(s); if(rc!=101) throw new Exception("step rc="+rc+" err="+U(sqlite3_errmsg(db)));
        } finally { sqlite3_finalize(s); }
        var result = new Dictionary<string,object>();
        result["existed"] = existed;
        result["inserted"] = existed ? 0 : 1;
        result["updated"] = existed ? 1 : 0;
        return result;
    }
    public static Dictionary<string,object> Delete(IntPtr db, string id){
        string sql = "DELETE FROM user_report WHERE id = ?";
        IntPtr s; int rc=sqlite3_prepare_v2(db,B(sql),-1,out s,IntPtr.Zero); if(rc!=0) throw new Exception("prepare rc="+rc+" err="+U(sqlite3_errmsg(db)));
        try {
            BindText(s,1,id);
            rc = sqlite3_step(s); if(rc!=101) throw new Exception("step rc="+rc+" err="+U(sqlite3_errmsg(db)));
        } finally { sqlite3_finalize(s); }
        int changes = sqlite3_changes(db);
        var result = new Dictionary<string,object>();
        result["deleted"] = changes > 0 ? 1 : 0;
        return result;
    }
}
'@
if (-not ('URDB' -as [type])) { Add-Type -TypeDefinition $code -Language CSharp }

$DbPath = (Resolve-Path -LiteralPath $DbPath).Path
$dbh = [IntPtr]::Zero
$rcOpen = [URDB]::sqlite3_open16($DbPath, [ref]$dbh)
if ($rcOpen -ne 0) { throw "sqlite3_open16 failed rc=$rcOpen path=$DbPath" }
try { [URDB]::EnsureSchema($dbh) } finally { [URDB]::sqlite3_close($dbh) | Out-Null }

$listener = [System.Net.HttpListener]::new()
$listener.Prefixes.Add($Prefix)
$listener.Start()
Write-Host "user_report receiver listening: $Prefix"
Write-Host "DB: $DbPath"
Write-Host "POST JSON to ${Prefix}api/user-report"
Write-Host "DELETE ${Prefix}api/user-report/<id>"

while ($listener.IsListening) {
  $ctx = $null
  try {
    $ctx = $listener.GetContext()
    $method = $ctx.Request.HttpMethod.ToUpperInvariant()
    $path = $ctx.Request.Url.AbsolutePath.TrimEnd('/').ToLowerInvariant()

    if ($method -eq 'OPTIONS') {
      $ctx.Response.Headers['Access-Control-Allow-Origin'] = '*'
      $ctx.Response.Headers['Access-Control-Allow-Methods'] = 'GET,POST,DELETE,OPTIONS'
      $ctx.Response.Headers['Access-Control-Allow-Headers'] = 'Content-Type'
      $ctx.Response.StatusCode = 204
      $ctx.Response.Close()
      continue
    }

    if ($method -eq 'GET' -and ($path -eq '/api/health' -or $path -eq '/health')) {
      Write-JsonResponse $ctx 200 @{ ok=$true; service='user_report_receiver'; db=$DbPath }
      continue
    }

    $isReportCollection = ($path -eq '/api/user-report' -or $path -eq '/user-report')
    $idFromPath = ''
    foreach ($prefix in @('/api/user-report/', '/user-report/')) {
      if ($path.StartsWith($prefix)) {
        $idFromPath = [Uri]::UnescapeDataString($ctx.Request.Url.AbsolutePath.Substring($prefix.Length)).Trim()
        break
      }
    }

    if ($method -eq 'DELETE' -and ($isReportCollection -or $idFromPath -ne '')) {
      if ($idFromPath -ne '') {
        $delId = $idFromPath
      } else {
        $qId = $ctx.Request.QueryString['id']
        $delId = if ($null -eq $qId) { '' } else { [Uri]::UnescapeDataString($qId).Trim() }
      }
      if ([string]::IsNullOrWhiteSpace($delId) -or $delId -notmatch '^[A-Za-z0-9._:-]{1,128}$') {
        Write-JsonResponse $ctx 400 @{ ok=$false; error='Invalid or missing id' }
        continue
      }

      $dbh = [IntPtr]::Zero
      $rc = [URDB]::sqlite3_open16($DbPath, [ref]$dbh)
      if ($rc -ne 0) { Write-JsonResponse $ctx 500 @{ ok=$false; error='DB open failed'; rc=$rc }; continue }
      try {
        [URDB]::Exec($dbh, 'BEGIN')
        $r = [URDB]::Delete($dbh, $delId)
        [URDB]::Exec($dbh, 'COMMIT')
        $countRows = [URDB]::Q($dbh, "SELECT COUNT(*) AS n FROM user_report")
        $total = [int]$countRows[0]['n']
      } catch {
        try { [URDB]::Exec($dbh,'ROLLBACK') } catch {}
        [URDB]::sqlite3_close($dbh) | Out-Null
        Write-JsonResponse $ctx 500 @{ ok=$false; error='DB delete failed'; detail=$_.Exception.Message }
        continue
      }
      [URDB]::sqlite3_close($dbh) | Out-Null

      $deleted = [int]$r.deleted
      if ($deleted -eq 0) {
        Write-JsonResponse $ctx 404 @{ ok=$false; deleted=0; id=$delId; error='Report not found'; tableCount=$total }
      } else {
        Write-JsonResponse $ctx 200 @{ ok=$true; deleted=1; id=$delId; tableCount=$total }
      }
      continue
    }

    if ($method -ne 'POST' -or -not $isReportCollection) {
      Write-JsonResponse $ctx 404 @{ ok=$false; error='Not found'; hint='POST /api/user-report or DELETE /api/user-report/<id>' }
      continue
    }

    $body = $null
    try { $body = Read-BodyJson $ctx } catch { Write-JsonResponse $ctx 400 @{ ok=$false; error='Invalid JSON body' }; continue }
    if ($null -eq $body) { Write-JsonResponse $ctx 400 @{ ok=$false; error='Empty JSON body' }; continue }

    $id = [string](Get-Prop $body 'id')
    $type = [string](Get-Prop $body 'type')
    $description = Get-Prop $body 'description'
    if ($null -eq $description) { $description = '' } else { $description = [string]$description }
    $latRaw = Get-Prop $body 'lat'
    $lngRaw = Get-Prop $body 'lng'
    $confidence = [string](Get-Prop $body 'confidence')
    $status = [string](Get-Prop $body 'status')
    $createdAt = [string](Get-Prop $body 'createdAt')
    $deviceId = [string](Get-Prop $body 'deviceId')

    $missing = @()
    foreach ($pair in @(@{k='id';v=$id},@{k='type';v=$type},@{k='lat';v=$latRaw},@{k='lng';v=$lngRaw},@{k='createdAt';v=$createdAt},@{k='deviceId';v=$deviceId})) {
      if ($null -eq $pair.v -or [string]::IsNullOrWhiteSpace([string]$pair.v)) { $missing += $pair.k }
    }
    if ($missing.Count -gt 0) { Write-JsonResponse $ctx 400 @{ ok=$false; error='Missing required fields'; missing=$missing }; continue }

    $lat = 0.0; $lng = 0.0
    $okLat = [double]::TryParse([string]$latRaw, [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$lat)
    $okLng = [double]::TryParse([string]$lngRaw, [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$lng)
    if (-not $okLat -or -not $okLng) { Write-JsonResponse $ctx 400 @{ ok=$false; error='lat/lng must be numeric' }; continue }
    if ($lat -lt -90 -or $lat -gt 90 -or $lng -lt -180 -or $lng -gt 180) { Write-JsonResponse $ctx 400 @{ ok=$false; error='lat/lng out of range'; lat=$lat; lng=$lng }; continue }

    if ([string]::IsNullOrWhiteSpace($confidence)) { $confidence = 'Pending' }
    if ([string]::IsNullOrWhiteSpace($status)) { $status = 'Active' }

    $dbh = [IntPtr]::Zero
    $rc = [URDB]::sqlite3_open16($DbPath, [ref]$dbh)
    if ($rc -ne 0) { Write-JsonResponse $ctx 500 @{ ok=$false; error='DB open failed'; rc=$rc }; continue }
    try {
      [URDB]::Exec($dbh, 'BEGIN')
      $r = [URDB]::Upsert($dbh, $id.Trim(), $type.Trim(), $description, $lat, $lng, $confidence.Trim(), $status.Trim(), $createdAt.Trim(), $deviceId.Trim())
      [URDB]::Exec($dbh, 'COMMIT')
      $countRows = [URDB]::Q($dbh, "SELECT COUNT(*) AS n FROM user_report")
      $total = [int]$countRows[0]['n']
    } catch {
      try { [URDB]::Exec($dbh,'ROLLBACK') } catch {}
      [URDB]::sqlite3_close($dbh) | Out-Null
      Write-JsonResponse $ctx 500 @{ ok=$false; error='DB write failed'; detail=$_.Exception.Message }
      continue
    }
    [URDB]::sqlite3_close($dbh) | Out-Null

    $action = if ($r.existed) { 'updated' } else { 'inserted' }
    Write-JsonResponse $ctx 200 @{ ok=$true; action=$action; inserted=[int]$r.inserted; updated=[int]$r.updated; id=$id.Trim(); tableCount=$total }
  } catch {
    if ($ctx) { try { Write-JsonResponse $ctx 500 @{ ok=$false; error='Internal error'; detail=$_.Exception.Message } } catch {} }
  }
}
