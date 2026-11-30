/**
 * 携程收藏酒店价格监控（AutoJs6）。
 *
 * 使用前：启用无障碍服务，安装并登录携程旅行，解锁屏幕并允许截图；填写下面的配置。
 * 先在携程手动设置入住/离店日期、入住人数、房间数等筛选条件，并确保各酒店使用相同条件。
 * 脚本不会修改这些条件；每次运行前请核对。入住日期变化时须同步修改配置。
 * 酒店详情截图必须同时显示酒店全称、完整的入住/离店日期（含年份）及房型价格，
 * 否则脚本会跳过该酒店，避免比较错误的数据。
 * 保持手机联网、允许后台运行。首次截图权限对话框请手动选择整个屏幕并授权。
 *
 * 截图会发送给配置的 AI 服务商，可能包含个人信息；请确认其隐私政策并妥善保管密钥、
 * webhook 和本地截图。仅识别截图中可见的价格，并非酒店全部房型的最低价；
 * AI 可能误识别，告警仅供参考。携程界面或无障碍节点变化时需调整下面的选择器。
 */
"use strict";

var CONFIG = {
    hotels: ["酒店一全称", "酒店二全称", "酒店三全称", "酒店四全称",
        "酒店五全称", "酒店六全称", "酒店七全称"],
    ai: {
        url: "https://api.moonshot.cn/v1/chat/completions",
        key: "",
        model: "" // 填写服务商当前支持的 OpenAI 兼容视觉模型名
    },
    wecomWebhook: "", // 留空只记录日志；不要分享此脚本中的密钥或 webhook
    checkIn: "", // YYYY-MM-DD
    checkOut: "", // YYYY-MM-DD
    scenario: "1间2人", // 手动填写筛选条件；改变人数等条件时也必须修改此值
    alertDropYuan: 10,
    loadWaitMs: 6000,
    stepDelayMs: 8000,
    maxScrolls: 12,
    saveScreenshots: true
};

var DIR = files.getSdcardPath() + "/ctrip_monitor";
var CSV_PATH = DIR + "/prices-v2.csv";
var SHOT_DIR = DIR + "/shots";
var CSV_HEADER = "采集日期,酒店,入住日期,离店日期,筛选条件,房型,每晚价格,取消政策\n";

function pad(n) { return n < 10 ? "0" + n : String(n); }

function localDate(offset, reference) {
    var d = reference ? new Date(reference.getTime()) : new Date();
    d.setDate(d.getDate() + offset);
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
}

function validDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    var parts = value.split("-");
    var d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
    return d.getFullYear() === Number(parts[0]) &&
        d.getMonth() + 1 === Number(parts[1]) && d.getDate() === Number(parts[2]);
}

function validateConfig() {
    if (!CONFIG.hotels.length || CONFIG.hotels.some(function (name) {
        return typeof name !== "string" || !name.trim() || /^酒店[一二三四五六七]全称$/.test(name);
    })) throw new Error("请填写收藏列表中的酒店全称");
    if (CONFIG.hotels.some(function (name, i) { return CONFIG.hotels.indexOf(name) !== i; })) {
        throw new Error("酒店名称不能重复");
    }
    if (!/^https:\/\//i.test(CONFIG.ai.url) || !CONFIG.ai.key.trim() || !CONFIG.ai.model.trim()) {
        throw new Error("请填写 HTTPS AI 接口地址、密钥和视觉模型名");
    }
    if (CONFIG.wecomWebhook && !/^https:\/\//i.test(CONFIG.wecomWebhook)) {
        throw new Error("企业微信 webhook 必须使用 HTTPS");
    }
    if (!validDate(CONFIG.checkIn) || !validDate(CONFIG.checkOut) ||
        CONFIG.checkIn >= CONFIG.checkOut || !CONFIG.scenario.trim()) {
        throw new Error("请填写有效的入住/离店日期和筛选条件");
    }
    if (!(CONFIG.alertDropYuan > 0) || !(CONFIG.maxScrolls > 0)) {
        throw new Error("降价阈值和最大翻页次数必须大于 0");
    }
}

function clickNode(node) {
    if (!node) return false;
    var b = node.bounds();
    return click(b.centerX(), b.centerY());
}

function listVisible() {
    var node = textMatches(/^(我的收藏|收藏|心愿单|我的心愿单)$/).findOnce();
    return !!node && node.bounds().centerY() < device.height * 0.3;
}

function closePopups() {
    for (var i = 0; i < 3; i++) {
        var node = textMatches(/^(跳过|跳过广告)$/).findOne(1000) ||
            descMatches(/^(关闭|close)$/i).findOne(500);
        if (!node || !clickNode(node)) break;
        sleep(1000);
    }
}

function gotoFavorites() {
    if (!app.launchApp("携程旅行")) return false;
    sleep(CONFIG.loadWaitMs);
    closePopups();
    if (!clickNode(text("我的").findOne(6000))) return false;
    sleep(2500);
    if (!clickNode(textMatches(/^(收藏|我的收藏|心愿单|我的心愿单)$/).findOne(5000))) return false;
    sleep(CONFIG.loadWaitMs);
    return listVisible();
}

function scrollList(down) {
    var x = device.width / 2;
    var from = device.height * (down ? 0.8 : 0.3);
    var to = device.height * (down ? 0.3 : 0.8);
    swipe(x, from, x, to, 500);
    sleep(800);
}

function openHotel(name) {
    // 每家从列表顶部开始，避免上一家位于列表末尾时漏查前面的酒店。
    for (var i = 0; i < CONFIG.maxScrolls; i++) scrollList(false);
    for (var j = 0; j <= CONFIG.maxScrolls; j++) {
        var node = text(name).findOne(1000);
        if (node) {
            if (!clickNode(node)) throw new Error("点击酒店失败");
            sleep(CONFIG.loadWaitMs);
            if (listVisible()) throw new Error("点击后仍在收藏列表");
            return true;
        }
        if (j < CONFIG.maxScrolls) scrollList(true);
    }
    return false;
}

function backToList() {
    if (listVisible()) return true;
    for (var i = 0; i < 2; i++) {
        back();
        sleep(2500);
        if (listVisible()) return true;
    }
    return false;
}

function sanitize(name) {
    return name.replace(/[\/\\:*?"<>|\r\n]/g, "_");
}

function captureFor(name) {
    var img = captureScreen();
    if (!img) throw new Error("截图失败");
    var collectedAt = new Date();
    try {
        if (CONFIG.saveScreenshots) {
            var path = SHOT_DIR + "/" + localDate(0, collectedAt) + "_" +
                collectedAt.getTime() + "_" + sanitize(name) + ".jpg";
            if (!images.save(img, path, "jpg", 80)) throw new Error("截图保存失败");
        }
        return { base64: images.toBase64(img, "jpg", 80), collectedAt: collectedAt };
    } finally {
        img.recycle();
    }
}

function aiRecognize(base64, hotel) {
    var prompt = "这是携程酒店详情页截图。仅输出 JSON："
        + '{"hotel":"酒店全称或null","check_in":"YYYY-MM-DD或null","check_out":"YYYY-MM-DD或null",'
        + '"rooms":[{"room_type":"房型","price":每晚人民币价格数字,"cancel_policy":"取消政策或null"}]}。'
        + "只提取截图中明确可见的每晚价格，不要推测、计算总价或编造年份和日期；"
        + "无法确认酒店全称、完整日期或价格则填 null。最多提取3个房型。";
    var response;
    try {
        response = http.postJson(CONFIG.ai.url, {
            model: CONFIG.ai.model,
            temperature: 0,
            messages: [{ role: "user", content: [
                { type: "text", text: prompt },
                { type: "image_url", image_url: { url: "data:image/jpeg;base64," + base64 } }
            ] }]
        }, { headers: { Authorization: "Bearer " + CONFIG.ai.key }, timeout: 60000 });
    } catch (e) {
        throw new Error("AI 接口请求失败，请检查网络和接口配置");
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
        throw new Error("AI 接口返回 HTTP " + response.statusCode);
    }
    var data;
    try {
        var body = JSON.parse(response.body.string());
        var content = body.choices[0].message.content;
        var match = content.match(/\{[\s\S]*\}/);
        data = JSON.parse(match[0]);
    } catch (e) {
        throw new Error("AI 返回的内容不是有效 JSON");
    }
    if (typeof data.hotel !== "string" || data.hotel.trim() !== hotel.trim()) {
        throw new Error("截图中酒店名称无法确认或与收藏名称不符");
    }
    if (data.check_in !== CONFIG.checkIn || data.check_out !== CONFIG.checkOut) {
        throw new Error("截图中入住/离店日期无法确认或与配置不符");
    }
    if (!Array.isArray(data.rooms)) throw new Error("AI 未返回房型列表");
    var rooms = data.rooms.filter(function (room) {
        return room && typeof room.price === "number" && isFinite(room.price) &&
            room.price > 20 && room.price < 100000 &&
            typeof room.room_type === "string" && room.room_type.trim();
    });
    rooms.sort(function (a, b) { return a.price - b.price; });
    if (!rooms.length) throw new Error("截图中没有识别到有效房型价格");
    return rooms.slice(0, 3);
}

// 只允许单行字段，并防止电子表格把文本字段当作公式执行。
function csvText(value) {
    var text = String(value == null ? "" : value).replace(/[\r\n]/g, " ");
    return /^[\s]*[=+\-@]/.test(text) ? "'" + text : text;
}

function csvField(value) {
    return '"' + csvText(value).replace(/"/g, '""') + '"';
}

function parseCsvLine(line) {
    var fields = [], value = "", quoted = false;
    for (var i = 0; i < line.length; i++) {
        var ch = line.charAt(i);
        if (ch === '"') {
            if (quoted && line.charAt(i + 1) === '"') { value += '"'; i++; }
            else quoted = !quoted;
        } else if (ch === "," && !quoted) {
            fields.push(value);
            value = "";
        } else value += ch;
    }
    if (quoted) return [];
    fields.push(value);
    return fields;
}

function appendCsv(date, hotel, room) {
    var row = [date, hotel, CONFIG.checkIn, CONFIG.checkOut, CONFIG.scenario,
        room.room_type, room.price, typeof room.cancel_policy === "string" ? room.cancel_policy : ""];
    files.append(CSV_PATH, row.map(csvField).join(",") + "\n");
}

function yesterdayPrice(date, hotel) {
    if (!files.exists(CSV_PATH)) return null;
    var lines = files.read(CSV_PATH).split("\n"), min = null;
    for (var i = 1; i < lines.length; i++) {
        var c = parseCsvLine(lines[i]);
        if (c.length !== 8 || c[0] !== date || c[1] !== csvText(hotel) ||
            c[2] !== CONFIG.checkIn || c[3] !== CONFIG.checkOut ||
            c[4] !== csvText(CONFIG.scenario)) continue;
        var p = Number(c[6]);
        if (isFinite(p) && p > 20 && p < 100000 && (min === null || p < min)) min = p;
    }
    return min;
}

function notifyAll(title, lines) {
    var content = title + "\n" + lines.join("\n");
    log(content);
    if (/^https:\/\//i.test(CONFIG.wecomWebhook)) {
        try {
            var res = http.postJson(CONFIG.wecomWebhook, {
                msgtype: "text", text: { content: content }
            }, { timeout: 15000 });
            var body = JSON.parse(res.body.string());
            if (res.statusCode < 200 || res.statusCode >= 300 || body.errcode !== 0) {
                log("企业微信推送失败，请检查 webhook 和机器人配置");
            }
        } catch (e) {
            log("企业微信推送失败，请检查网络和机器人配置");
        }
    }
    toast(title);
}

function main() {
    var started = new Date().getTime();
    validateConfig();
    auto.waitFor();
    files.ensureDir(DIR + "/");
    if (CONFIG.saveScreenshots) files.ensureDir(SHOT_DIR + "/");
    device.wakeUpIfNeeded();
    device.keepScreenOn();
    try {
        if (!requestScreenCapture(false)) throw new Error("截图权限获取失败，请手动授权后重试");
        if (!gotoFavorites()) throw new Error("未能进入或确认收藏列表，请检查携程界面");
        if (!files.exists(CSV_PATH)) files.write(CSV_PATH, CSV_HEADER);
        var report = [], alerts = [], errors = [];
        for (var i = 0; i < CONFIG.hotels.length; i++) {
            var name = CONFIG.hotels[i];
            try {
                if (!openHotel(name)) {
                    errors.push(name + "：收藏列表中未找到");
                } else {
                    var shot = captureFor(name);
                    var date = localDate(0, shot.collectedAt);
                    var yesterday = localDate(-1, shot.collectedAt);
                    var rooms = aiRecognize(shot.base64, name);
                    var old = yesterdayPrice(yesterday, name);
                    for (var r = 0; r < rooms.length; r++) appendCsv(date, name, rooms[r]);
                    var current = rooms[0].price;
                    var line = name + " 可见最低每晚 ¥" + current;
                    if (old !== null) {
                        var diff = Math.round((current - old) * 100) / 100;
                        line += "（较昨日 " + (diff > 0 ? "+" : "") + diff + "）";
                        if (diff <= -CONFIG.alertDropYuan) {
                            alerts.push("【降价】" + name + " ¥" + old + " → ¥" + current);
                        }
                    } else line += "（无相同条件的昨日记录）";
                    report.push(line);
                }
            } catch (e) {
                errors.push(name + "：" + (e.message || String(e)));
            }
            if (!backToList()) {
                errors.push("无法确认已返回收藏列表，停止后续酒店监控");
                break;
            }
            if (i + 1 < CONFIG.hotels.length) sleep(CONFIG.stepDelayMs);
        }
        if (errors.length) report = report.concat(["—— 异常 ——"], errors);
        var title = alerts.length ? "携程监控：" + alerts.length + " 家降价" :
            (errors.length ? "携程监控完成（有异常）" : "携程监控完成（无降价）");
        notifyAll(title, alerts.concat(["—— 当日明细 ——"], report));
        log("耗时 " + Math.round((new Date().getTime() - started) / 1000) + " 秒");
    } finally {
        device.cancelKeepingAwake();
    }
}

try {
    main();
} catch (e) {
    toastLog("监控失败：" + (e.message || String(e)));
    notifyAll("携程监控失败", ["启动失败或运行中断，请在设备上查看日志"]);
}
