var __assign = (this && this.__assign) || function () {
    __assign = Object.assign || function(t) {
        for (var s, i = 1, n = arguments.length; i < n; i++) {
            s = arguments[i];
            for (var p in s) if (Object.prototype.hasOwnProperty.call(s, p))
                t[p] = s[p];
        }
        return t;
    };
    return __assign.apply(this, arguments);
};
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
var __generator = (this && this.__generator) || function (thisArg, body) {
    var _ = { label: 0, sent: function() { if (t[0] & 1) throw t[1]; return t[1]; }, trys: [], ops: [] }, f, y, t, g = Object.create((typeof Iterator === "function" ? Iterator : Object).prototype);
    return g.next = verb(0), g["throw"] = verb(1), g["return"] = verb(2), typeof Symbol === "function" && (g[Symbol.iterator] = function() { return this; }), g;
    function verb(n) { return function (v) { return step([n, v]); }; }
    function step(op) {
        if (f) throw new TypeError("Generator is already executing.");
        while (g && (g = 0, op[0] && (_ = 0)), _) try {
            if (f = 1, y && (t = op[0] & 2 ? y["return"] : op[0] ? y["throw"] || ((t = y["return"]) && t.call(y), 0) : y.next) && !(t = t.call(y, op[1])).done) return t;
            if (y = 0, t) op = [op[0] & 2, t.value];
            switch (op[0]) {
                case 0: case 1: t = op; break;
                case 4: _.label++; return { value: op[1], done: false };
                case 5: _.label++; y = op[1]; op = [0]; continue;
                case 7: op = _.ops.pop(); _.trys.pop(); continue;
                default:
                    if (!(t = _.trys, t = t.length > 0 && t[t.length - 1]) && (op[0] === 6 || op[0] === 2)) { _ = 0; continue; }
                    if (op[0] === 3 && (!t || (op[1] > t[0] && op[1] < t[3]))) { _.label = op[1]; break; }
                    if (op[0] === 6 && _.label < t[1]) { _.label = t[1]; t = op; break; }
                    if (t && _.label < t[2]) { _.label = t[2]; _.ops.push(op); break; }
                    if (t[2]) _.ops.pop();
                    _.trys.pop(); continue;
            }
            op = body.call(thisArg, _);
        } catch (e) { op = [6, e]; y = 0; } finally { f = t = 0; }
        if (op[0] & 5) throw op[1]; return { value: op[0] ? op[1] : void 0, done: true };
    }
};
var __spreadArray = (this && this.__spreadArray) || function (to, from, pack) {
    if (pack || arguments.length === 2) for (var i = 0, l = from.length, ar; i < l; i++) {
        if (ar || !(i in from)) {
            if (!ar) ar = Array.prototype.slice.call(from, 0, i);
            ar[i] = from[i];
        }
    }
    return to.concat(ar || Array.prototype.slice.call(from));
};
var _a, _b;
var _this = this;
/**
 * Demo data, created through the public APIs exactly as users would (so every event, decision
 * and certificate is real). Idempotent: does nothing if the demo course already exists.
 *
 *   docker compose logs demo-seed     # prints the demo partner API key and phone numbers
 */
var BASE = (_a = process.env.GATEWAY_URL) !== null && _a !== void 0 ? _a : 'http://localhost:8080';
var PASSWORD = (_b = process.env.DEMO_PASSWORD) !== null && _b !== void 0 ? _b : 'skillpass-demo';
var sleep = function (ms) { return new Promise(function (r) { return setTimeout(r, ms); }); };
function call(method_1, path_1, token_1, body_1) {
    return __awaiter(this, arguments, void 0, function (method, path, token, body, csv) {
        var headers, res, text, json;
        if (csv === void 0) { csv = false; }
        return __generator(this, function (_a) {
            switch (_a.label) {
                case 0:
                    headers = {};
                    if (token)
                        headers.authorization = "Bearer ".concat(token);
                    if (body !== undefined)
                        headers['content-type'] = csv ? 'text/csv' : 'application/json';
                    return [4 /*yield*/, fetch(BASE + path, { method: method, headers: headers, body: body === undefined ? undefined : csv ? String(body) : JSON.stringify(body) })];
                case 1:
                    res = _a.sent();
                    return [4 /*yield*/, res.text()];
                case 2:
                    text = _a.sent();
                    json = text ? JSON.parse(text) : undefined;
                    if (!res.ok)
                        throw new Error("".concat(method, " ").concat(path, " \u2192 ").concat(res.status, ": ").concat(text.slice(0, 300)));
                    return [2 /*return*/, json];
            }
        });
    });
}
function until(what_1, fn_1) {
    return __awaiter(this, arguments, void 0, function (what, fn, timeoutMs) {
        var end, v, _a;
        if (timeoutMs === void 0) { timeoutMs = 120000; }
        return __generator(this, function (_b) {
            switch (_b.label) {
                case 0:
                    end = Date.now() + timeoutMs;
                    _b.label = 1;
                case 1:
                    if (!(Date.now() < end)) return [3 /*break*/, 7];
                    _b.label = 2;
                case 2:
                    _b.trys.push([2, 4, , 5]);
                    return [4 /*yield*/, fn()];
                case 3:
                    v = _b.sent();
                    if (v)
                        return [2 /*return*/, v];
                    return [3 /*break*/, 5];
                case 4:
                    _a = _b.sent();
                    return [3 /*break*/, 5];
                case 5: return [4 /*yield*/, sleep(1000)];
                case 6:
                    _b.sent();
                    return [3 /*break*/, 1];
                case 7: throw new Error("timed out waiting for ".concat(what));
            }
        });
    });
}
var login = function (username) { return until("login ".concat(username), function () { return __awaiter(_this, void 0, void 0, function () { return __generator(this, function (_a) {
    switch (_a.label) {
        case 0: return [4 /*yield*/, call('POST', '/api/identity/auth/login', undefined, { username: username, password: PASSWORD })];
        case 1: return [2 /*return*/, (_a.sent()).token];
    }
}); }); }); };
var RULES = {
    ELEC: { minAttendancePct: 75, components: [{ key: 'theory', label: 'Theory', maxMarks: 100, minMarks: 40, required: true }, { key: 'practical', label: 'Practical', maxMarks: 100, minMarks: 50, required: true }] },
    SOLAR: { minAttendancePct: 80, components: [{ key: 'theory', label: 'Theory', maxMarks: 100, minMarks: 45, required: true }, { key: 'practical', label: 'Practical', maxMarks: 100, minMarks: 60, required: true }], minTotalPct: 55 },
};
var NAMES = ['Asha Kumari', 'Ravi Shankar', 'Meena Iyer', 'Arjun Reddy', 'Kavya Nair', 'Suresh Patel', 'Divya Menon', 'Kiran Das', 'Lakshmi Rao', 'Manoj Singh', 'Pooja Sharma', 'Imran Khan'];
function csv(rows) {
    return __spreadArray(['id_type,id_number,name,phone,date_of_birth,attendance_pct,theory,practical'], rows.map(function (r) { return "ENROLMENT,".concat(r.id, ",").concat(r.name, ",").concat(r.phone, ",").concat(r.dob, ",").concat(r.att, ",").concat(r.theory, ",").concat(r.practical); }), true).join('\n');
}
function queueStage(token, batchId) {
    return __awaiter(this, void 0, void 0, function () {
        var _this = this;
        return __generator(this, function (_a) {
            return [2 /*return*/, until("stage for ".concat(batchId), function () { return __awaiter(_this, void 0, void 0, function () { return __generator(this, function (_a) {
                    switch (_a.label) {
                        case 0: return [4 /*yield*/, call('GET', '/api/workflow/queue', token)];
                        case 1: return [2 /*return*/, (_a.sent()).find(function (s) { return s.batch_id === batchId; })];
                    }
                }); }); })];
        });
    });
}
function main() {
    return __awaiter(this, void 0, void 0, function () {
        var state, courses, _a, centreA, centreB, officer1, officer2, elec, solar, b1, b1rows, s1, s1state, detail, lowAttendance, b2, b3, partner, key, issued;
        var _this = this;
        return __generator(this, function (_b) {
            switch (_b.label) {
                case 0: return [4 /*yield*/, login('state')];
                case 1:
                    state = _b.sent();
                    return [4 /*yield*/, call('GET', '/api/intake/courses', state)];
                case 2:
                    courses = (_b.sent());
                    if (courses.some(function (c) { return c.code === 'ELEC-101'; })) {
                        console.log('Demo data already present; nothing to do.');
                        return [2 /*return*/];
                    }
                    return [4 /*yield*/, Promise.all(['centre-a', 'centre-b', 'officer1', 'officer2'].map(login))];
                case 3:
                    _a = _b.sent(), centreA = _a[0], centreB = _a[1], officer1 = _a[2], officer2 = _a[3];
                    return [4 /*yield*/, call('POST', '/api/intake/courses', state, { code: 'ELEC-101', title: 'Electrician (Domestic)', rules: RULES.ELEC, note: 'initial rules' })];
                case 4:
                    elec = _b.sent();
                    return [4 /*yield*/, call('POST', '/api/intake/courses', state, { code: 'SOLAR-201', title: 'Solar PV Installer', rules: RULES.SOLAR, note: 'initial rules' })];
                case 5:
                    solar = _b.sent();
                    // Rule versioning demo: the pass mark for theory was raised once.
                    return [4 /*yield*/, call('POST', "/api/intake/courses/".concat(elec.id, "/rules"), state, { rules: __assign(__assign({}, RULES.ELEC), { components: [__assign(__assign({}, RULES.ELEC.components[0]), { minMarks: 45 }), RULES.ELEC.components[1]] }), note: 'Theory pass mark raised from 40 to 45' })];
                case 6:
                    // Rule versioning demo: the pass mark for theory was raised once.
                    _b.sent();
                    return [4 /*yield*/, call('POST', '/api/intake/batches', centreA, { courseId: elec.id, title: 'Electrician — Nov 2026 morning batch' })];
                case 7:
                    b1 = _b.sent();
                    b1rows = NAMES.slice(0, 8).map(function (name, i) { return ({ id: "DEMO1".concat(String(i).padStart(4, '0')), name: name, phone: i === 0 ? '9900000001' : "98".concat(String(10000000 + i * 7331).slice(0, 8)), dob: "200".concat(i % 6, "-0").concat((i % 9) + 1, "-15"), att: i === 7 ? 70 : 88, theory: i === 6 ? 30 : 72, practical: 81 }); });
                    b1rows[0].dob = '2000-01-15';
                    return [4 /*yield*/, call('POST', "/api/intake/batches/".concat(b1.id, "/candidates"), centreA, csv(b1rows), true)];
                case 8:
                    _b.sent();
                    return [4 /*yield*/, call('POST', "/api/intake/batches/".concat(b1.id, "/submit"), centreA)];
                case 9:
                    _b.sent();
                    return [4 /*yield*/, queueStage(officer1, b1.id)];
                case 10:
                    s1 = _b.sent();
                    return [4 /*yield*/, call('POST', "/api/workflow/stages/".concat(s1.id, "/decisions"), officer1, { decision: 'APPROVE' })];
                case 11:
                    _b.sent();
                    return [4 /*yield*/, call('POST', "/api/workflow/stages/".concat(s1.id, "/decisions"), officer2, { decision: 'APPROVE' })];
                case 12:
                    _b.sent();
                    return [4 /*yield*/, queueStage(state, b1.id)];
                case 13:
                    s1state = _b.sent();
                    return [4 /*yield*/, call('GET', "/api/workflow/stages/".concat(s1state.id), state)];
                case 14:
                    detail = _b.sent();
                    lowAttendance = detail.candidates.find(function (c) { return c.name === NAMES[7]; });
                    return [4 /*yield*/, call('POST', "/api/workflow/stages/".concat(s1state.id, "/decisions"), state, {
                            decision: 'APPROVE',
                            overrides: lowAttendance ? [{ candidateId: lowAttendance.candidateId, reason: 'Hospitalised for 2 weeks; medical certificate verified by district office' }] : [],
                        })];
                case 15:
                    _b.sent();
                    return [4 /*yield*/, call('POST', '/api/intake/batches', centreA, { courseId: solar.id, title: 'Solar PV — Nov 2026 batch' })];
                case 16:
                    b2 = _b.sent();
                    return [4 /*yield*/, call('POST', "/api/intake/batches/".concat(b2.id, "/candidates"), centreA, csv(NAMES.slice(0, 6).map(function (name, i) { return ({ id: "DEMO2".concat(String(i).padStart(4, '0')), name: "".concat(name.split(' ')[0], " ").concat(['Verma', 'Joshi', 'Bose', 'Pillai', 'Ghosh', 'Mehta'][i]), phone: "97".concat(String(20000000 + i * 1931).slice(0, 8)), dob: '2001-06-20', att: 90 - i * 3, theory: 60 + i, practical: i === 5 ? 'AB' : 70 }); })), true)];
                case 17:
                    _b.sent();
                    return [4 /*yield*/, call('POST', "/api/intake/batches/".concat(b2.id, "/submit"), centreA)];
                case 18:
                    _b.sent();
                    return [4 /*yield*/, call('POST', '/api/intake/batches', centreB, { courseId: elec.id, title: 'Electrician — Lakeview evening batch' })];
                case 19:
                    b3 = _b.sent();
                    return [4 /*yield*/, call('POST', "/api/intake/batches/".concat(b3.id, "/candidates"), centreB, csv(NAMES.slice(8, 12).map(function (name, i) { return ({ id: "DEMO3".concat(String(i).padStart(4, '0')), name: name, phone: "96".concat(String(30000000 + i * 911).slice(0, 8)), dob: '1999-03-03', att: 85, theory: 66, practical: 77 }); })), true)];
                case 20:
                    _b.sent();
                    return [4 /*yield*/, call('POST', "/api/intake/batches/".concat(b3.id, "/submit"), centreB)];
                case 21:
                    _b.sent();
                    return [4 /*yield*/, call('POST', '/api/partners/', state, { name: 'Demo Job Portal', webhookUrl: 'http://providers:4000/partner-portal/demo-portal/webhooks' })];
                case 22:
                    partner = _b.sent();
                    return [4 /*yield*/, call('POST', "/api/partners/".concat(partner.id, "/keys"), state, {})];
                case 23:
                    key = _b.sent();
                    return [4 /*yield*/, until('demo certificates', function () { return __awaiter(_this, void 0, void 0, function () {
                            var r;
                            return __generator(this, function (_a) {
                                switch (_a.label) {
                                    case 0: return [4 /*yield*/, call('GET', "/api/certificate/batches/".concat(b1.id, "/issuance"), state)];
                                    case 1:
                                        r = _a.sent();
                                        return [2 /*return*/, r.summary.active >= 7 ? r : undefined];
                                }
                            });
                        }); })];
                case 24:
                    issued = _b.sent();
                    console.log('\n=== SkillPass demo data ready ===');
                    console.log("Web app:            ".concat(BASE, "   (staff password: ").concat(PASSWORD, ")"));
                    console.log("Certificates:       ".concat(issued.certificates.map(function (c) { return c.number; }).join(', ')));
                    console.log("Verify one:         ".concat(BASE, "/verify/").concat(issued.certificates[0].number));
                    console.log('Candidate login:    phone +919900000001, date of birth 2000-01-15; read the OTP at http://localhost:4000/_inbox?to=%2B919900000001');
                    console.log("Partner API key:    ".concat(key.apiKey));
                    console.log("Partner webhook secret: ".concat(partner.webhookSecret));
                    console.log('Partner webhooks received: http://localhost:4000/partner-portal/demo-portal/webhooks');
                    return [2 /*return*/];
            }
        });
    });
}
main().catch(function (err) {
    console.error(String(err));
    process.exit(1);
});
