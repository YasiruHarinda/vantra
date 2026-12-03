// Q2: data quality of telemetry events
const T = db.telemetryevents;
const total = T.countDocuments();
const pct = (a, b = total) => `${a} (${(100 * a / b).toFixed(2)}%)`;
const agg = (p) => T.aggregate(p, { allowDiskUse: true }).toArray();

print('total events:', total);

print('\n== Exact duplicates (same vehicleId, recordedAt, receivedAt, location, battery)');
const dupGroups = agg([
  { $group: { _id: { v: '$vehicleId', rec: '$recordedAt', recv: '$receivedAt', loc: '$location', b: '$batteryLevel' }, n: { $sum: 1 } } },
  { $match: { n: { $gt: 1 } } },
  { $group: { _id: null, groups: { $sum: 1 }, extra: { $sum: { $subtract: ['$n', 1] } }, vehicles: { $addToSet: '$_id.v' } } },
  { $project: { _id: 0, groups: 1, extra: 1, vehicles: { $size: '$vehicles' } } },
]);
printjson(dupGroups);
print('extra (redundant) docs as share of all events:', pct(dupGroups[0] ? dupGroups[0].extra : 0));

print('\n== Missing fields');
print('no location:', pct(T.countDocuments({ location: { $exists: false } })));
print('no batteryLevel:', pct(T.countDocuments({ batteryLevel: { $exists: false } })));
print('both missing:', T.countDocuments({ location: { $exists: false }, batteryLevel: { $exists: false } }));
print('no recordedAt / no receivedAt:', T.countDocuments({ recordedAt: { $exists: false } }), '/', T.countDocuments({ receivedAt: { $exists: false } }));
print('engineDiagnostics present:', T.countDocuments({ engineDiagnostics: { $exists: true } }));
print('vehicles with >=1 event missing location:', T.distinct('vehicleId', { location: { $exists: false } }).length);

print('\n== batteryLevel types');
printjson(agg([{ $group: { _id: { $type: '$batteryLevel' }, n: { $sum: 1 } } }, { $sort: { n: -1 } }]));
print('string values not matching /^\\d+%$/:', T.countDocuments({ batteryLevel: { $type: 'string', $not: /^\d+%$/ } }));
print('numeric out of 0..100:', T.countDocuments({ batteryLevel: { $type: 'number', $not: { $gte: 0, $lte: 100 } } }));
printjson(agg([{ $match: { batteryLevel: { $type: 'number' } } }, { $group: { _id: null, min: { $min: '$batteryLevel' }, max: { $max: '$batteryLevel' } } }]));
print('vehicles whose history mixes string and number battery:',
  agg([{ $match: { batteryLevel: { $exists: true } } }, { $group: { _id: '$vehicleId', t: { $addToSet: { $type: '$batteryLevel' } } } }, { $match: { 't.1': { $exists: true } } }, { $count: 'n' }]));
print('string/number cutover dates (by recordedAt):');
printjson(agg([{ $match: { batteryLevel: { $exists: true } } }, { $group: { _id: { $type: '$batteryLevel' }, first: { $min: '$recordedAt' }, last: { $max: '$recordedAt' } } }]));
print('a naive numeric query {batteryLevel: {$lt: 30}} matches:', T.countDocuments({ batteryLevel: { $lt: 30 } }),
      ' | string values that are really <30%:', T.countDocuments({ batteryLevel: { $in: Array.from({ length: 30 }, (_, i) => `${i}%`) } }));

print('\n== Coordinates');
print('lat/lng out of range:', T.countDocuments({ $or: [{ 'location.lat': { $not: { $gte: -90, $lte: 90 } } }, { 'location.lng': { $not: { $gte: -180, $lte: 180 } } }], location: { $exists: true } }));
printjson(agg([{ $match: { location: { $exists: true } } }, { $group: { _id: null, latMin: { $min: '$location.lat' }, latMax: { $max: '$location.lat' }, lngMin: { $min: '$location.lng' }, lngMax: { $max: '$location.lng' } } }]));

print('\n== Timestamps');
print('recordedAt AFTER receivedAt (device clock ahead of server):', pct(T.countDocuments({ $expr: { $gt: ['$recordedAt', '$receivedAt'] } })));
const gaps = agg([{ $project: { g: { $divide: [{ $subtract: ['$receivedAt', '$recordedAt'] }, 60000] } } },
  { $bucket: { groupBy: '$g', boundaries: [-1e9, -60, -15, -3, 0, 3, 15, 60, 240, 1e9], default: 'other', output: { n: { $sum: 1 } } } }]);
print('receivedAt - recordedAt (minutes) histogram:'); gaps.forEach(b => print('  >=', b._id, ':', pct(b.n)));
print('|drift| > 3 min (what DriftCorrectionJob would "correct"):', pct(T.countDocuments({ $expr: { $gt: [{ $abs: { $subtract: ['$receivedAt', '$recordedAt'] } }, 180000] } })));
const cutoff = new Date(Date.now() - 24 * 3600e3);
const last24 = T.countDocuments({ receivedAt: { $gte: cutoff } });
print('events received in last 24h:', last24, ' of which |drift|>3min:', pct(T.countDocuments({ receivedAt: { $gte: cutoff }, $expr: { $gt: [{ $abs: { $subtract: ['$receivedAt', '$recordedAt'] } }, 180000] } }), last24),
      ' missing location:', T.countDocuments({ receivedAt: { $gte: cutoff }, location: { $exists: false } }));
