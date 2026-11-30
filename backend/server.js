require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');

const app = express();
app.use(cors());
app.use(express.json());

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

// Hàm tiện ích: Chuyển "09:30" thành số phút tính từ 00:00 (570)
function timeToMinutes(tStr) {
  const [h, m] = tStr.trim().split(':').map(Number);
  return h * 60 + (m || 0);
}

// Hàm tiện ích: Kiểm tra 2 khoảng thời gian có đè lên nhau không
function isTimeOverlap(start1, end1, start2, end2) {
  return start1 < end2 && end1 > start2;
}

// Hàm tiện ích: Phân tích chuỗi "09:30 - 10:30" từ Database
function parseSlotRange(slotStr) {
  const parts = slotStr.split('-');
  if (parts.length !== 2) return null;
  return {
    start: timeToMinutes(parts[0]),
    end: timeToMinutes(parts[1])
  };
}

// Hàm tiện ích: Tính tiền sân tự động theo số phút thực tế + phụ thu khung giờ tối/đêm (18:30 - 06:00)
function calculateBookingPrice(pricePerHour, startMins, endMins) {
  let adjEnd = endMins <= startMins ? endMins + 24 * 60 : endMins;
  const durationHours = (adjEnd - startMins) / 60;
  const isNightSlot =
    isTimeOverlap(startMins, adjEnd, 18 * 60 + 30, 24 * 60) ||
    isTimeOverlap(startMins, adjEnd, 0, 6 * 60) ||
    isTimeOverlap(startMins, adjEnd, 24 * 60, 30 * 60);
  return Math.round(pricePerHour * durationHours + (isNightSlot ? 100000 : 0));
}

// Hàm kiểm tra SĐT nhà mạng Việt Nam thật và Email/Gmail khớp thông tin người dùng
function validateRegistration(fullName, phone, email) {
  if (!fullName || fullName.trim().length < 2) {
    return 'Họ và tên phải có ít nhất 2 ký tự!';
  }

  // 1. Kiểm tra đầu số nhà mạng di động Việt Nam đang hoạt động & chống gõ bừa
  const cleanPhone = (phone || '').replace(/\s+/g, '');
  const validVnMobileRegex = /^(03[2-9]|05[2689]|07[06-9]|08[1-9]|09[0-9])[0-9]{7}$/;
  const fakePhonePatterns = [
    /^0\d(\d)\1{7}$/,          // Lặp 8 số giống nhau (vd: 0988888888)
    /^0912345678$/,
    /^0987654321$/,
    /^0123456789$/,
    /^0900000000$/
  ];

  // Chặn số gõ bừa chỉ dùng 1-3 chữ số lặp đi lặp lại ở 8 số cuối
  const uniqueLast8Digits = new Set(cleanPhone.slice(2)).size;

  if (
    !validVnMobileRegex.test(cleanPhone) ||
    fakePhonePatterns.some(p => p.test(cleanPhone)) ||
    uniqueLast8Digits <= 3
  ) {
    return 'Số điện thoại không thuộc nhà mạng Việt Nam hoặc nghi ngờ số giả gõ bừa!';
  }

  // 2. Kiểm tra Email & chặn Gmail gõ loạn bàn phím / không khớp tên
  const cleanEmail = (email || '').trim().toLowerCase();
  const basicEmailRegex = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;
  if (!basicEmailRegex.test(cleanEmail)) {
    return 'Định dạng Email không hợp lệ!';
  }

  const [localPart, domain] = cleanEmail.split('@');
  const disposableDomains = [
    'tempmail.com', '10minutemail.com', 'yopmail.com', 'mailinator.com',
    'guerrillamail.com', 'sharklasers.com', 'trashmail.com', 'getnada.com',
    'fakeinbox.com', 'throwawaymail.com'
  ];

  if (disposableDomains.includes(domain)) {
    return 'Hệ thống không chấp nhận Email ảo dùng một lần!';
  }

  if (domain === 'gmail.com') {
    const fakePrefixes = ['test', 'admin', 'abc', '123456', 'user', 'demo', 'fake', 'khachhang', 'qwerty', 'asdfgh'];
    const lettersOnly = localPart.replace(/[^a-z]/g, '');

    // Chặn chuỗi không có nguyên âm hoặc 4 phụ âm đứng liền nhau (trừ các cụm tên Việt phổ biến)
    const hasNoVowel = lettersOnly.length >= 4 && !/[aeiouy]/.test(lettersOnly);
    const cleanedCommonClusters = lettersOnly.replace(/nguy|trung|phuong|truong|huong/g, '');
    const randomConsonants = /[bcdfghjklmnpqrstvwxz]{4,}/.test(cleanedCommonClusters);

    // Chuyển Họ tên sang không dấu để đối chiếu với tên Gmail
    const normalizedName = fullName
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .replace(/Đ/g, 'D')
      .toLowerCase()
      .trim();
    const nameTokens = normalizedName.split(/\s+/).filter(w => w.length >= 2);
    const matchesName = nameTokens.some(token => localPart.includes(token));

    if (
      localPart.length < 6 ||
      localPart.length > 30 ||
      fakePrefixes.includes(localPart) ||
      hasNoVowel ||
      randomConsonants ||
      !matchesName
    ) {
      return 'Địa chỉ Gmail không hợp lệ hoặc không khớp với Họ tên (nghi ngờ Gmail gõ bừa)!';
    }
  }

  return null; // Hợp lệ
}

app.get('/', (req, res) => {
  res.json({ message: 'SportField Cloud API is running!' });
});

// 1. Đăng nhập
app.post('/api/login', async (req, res) => {
  const { email, password } = req.body;
  try {
    const result = await pool.query(
      'SELECT id, full_name, email, phone, role FROM users WHERE LOWER(email) = LOWER($1) AND password = $2',
      [email.trim(), password]
    );
    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Sai email hoặc mật khẩu!' });
    }
    res.json({ user: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Đăng ký tài khoản mới (Kiểm tra SĐT/Gmail thật, tự đồng bộ cột & ràng buộc DB)
app.post('/api/register', async (req, res) => {
  const { full_name, email, phone, password } = req.body;

  const validationError = validateRegistration(full_name, phone, email);
  if (validationError) {
    return res.status(400).json({ error: validationError });
  }

  try {
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS phone VARCHAR(20)');
    await pool.query('ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check');

    const result = await pool.query(
      "INSERT INTO users (full_name, email, phone, password, role) VALUES ($1, $2, $3, $4, 'user') RETURNING id, full_name, email, phone, role",
      [full_name.trim(), email.trim().toLowerCase(), phone.replace(/\s+/g, ''), password]
    );
    res.status(201).json({ message: 'Đăng ký thành công!', user: result.rows[0] });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(400).json({ error: 'Email này đã được đăng ký rồi!' });
    }
    res.status(400).json({ error: 'Lỗi đăng ký: ' + err.message });
  }
});

// 3. Lấy danh sách sân bóng
app.get('/api/fields', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM fields ORDER BY id ASC');
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 4. Thêm sân bóng mới (Admin)
app.post('/api/fields', async (req, res) => {
  const { name, field_type, price_per_hour } = req.body;
  try {
    const result = await pool.query(
      "INSERT INTO fields (name, field_type, price_per_hour, status) VALUES ($1, $2, $3, 'active') RETURNING *",
      [name, field_type, price_per_hour]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 5. Lấy danh sách các khung giờ đã có người đặt của 1 sân trong ngày
app.get('/api/booked-slots', async (req, res) => {
  const { field_id, date } = req.query;
  try {
    const result = await pool.query(
      "SELECT time_slot, status FROM bookings WHERE field_id = $1 AND booking_date = $2 AND status != 'cancelled' ORDER BY time_slot ASC",
      [field_id, date]
    );
    res.json(result.rows.map(r => r.time_slot));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 6. Đặt sân mới theo giờ tự do (Kiểm tra trùng lặp thời gian)
app.post('/api/bookings', async (req, res) => {
  const { user_id, field_id, booking_date, start_time, end_time, time_slot, note } = req.body;
  try {
    let sTime = start_time;
    let eTime = end_time;
    if (!sTime && time_slot && time_slot.includes('-')) {
      [sTime, eTime] = time_slot.split('-').map(s => s.trim());
    }

    const reqStart = timeToMinutes(sTime);
    let reqEnd = timeToMinutes(eTime);
    if (reqEnd <= reqStart) reqEnd += 24 * 60;

    if (reqEnd - reqStart < 30) {
      return res.status(400).json({ error: 'Thời gian thuê sân tối thiểu là 30 phút!' });
    }

    // Kiểm tra trùng lịch với các đơn đã đặt trong cùng ngày & cùng sân
    const existing = await pool.query(
      "SELECT time_slot FROM bookings WHERE field_id = $1 AND booking_date = $2 AND status != 'cancelled'",
      [field_id, booking_date]
    );

    for (const row of existing.rows) {
      const range = parseSlotRange(row.time_slot);
      if (range) {
        const exEnd = range.end <= range.start ? range.end + 24 * 60 : range.end;
        if (isTimeOverlap(reqStart, reqEnd, range.start, exEnd)) {
          return res.status(409).json({
            error: `Khung giờ ${sTime} - ${eTime} bị trùng với lịch đã đặt (${row.time_slot})! Vui lòng chọn giờ khác.`
          });
        }
      }
    }

    const fieldRes = await pool.query('SELECT price_per_hour FROM fields WHERE id = $1', [field_id]);
    const basePrice = Number(fieldRes.rows[0].price_per_hour);
    const total_price = calculateBookingPrice(basePrice, reqStart, reqEnd);
    const formattedSlot = `${sTime} - ${eTime}`;

    const result = await pool.query(
      "INSERT INTO bookings (user_id, field_id, booking_date, time_slot, total_price, note, status) VALUES ($1, $2, $3, $4, $5, $6, 'pending') RETURNING *",
      [user_id, field_id, booking_date, formattedSlot, total_price, note || '']
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 7. Lấy danh sách lịch đặt sân
app.get('/api/bookings', async (req, res) => {
  const { user_id, role } = req.query;
  try {
    let query = `
      SELECT b.*, u.full_name, u.phone, f.name AS field_name, f.field_type
      FROM bookings b
      JOIN users u ON b.user_id = u.id
      JOIN fields f ON b.field_id = f.id
    `;
    const params = [];
    if (role !== 'admin' && user_id) {
      query += ' WHERE b.user_id = $1';
      params.push(user_id);
    }
    query += ' ORDER BY b.booking_date DESC, b.id DESC';
    const result = await pool.query(query, params);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 8. Cập nhật trạng thái đơn đặt sân (Admin)
app.put('/api/bookings/:id/status', async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;
  try {
    const result = await pool.query(
      'UPDATE bookings SET status = $1 WHERE id = $2 RETURNING *',
      [status, id]
    );
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 9. Thống kê doanh thu tổng hợp (Admin)
app.get('/api/stats', async (req, res) => {
  try {
    const fieldsCount = await pool.query("SELECT COUNT(*) FROM fields WHERE status = 'active'");
    const bookingsCount = await pool.query("SELECT COUNT(*) FROM bookings WHERE status != 'cancelled'");
    const revenueSum = await pool.query("SELECT COALESCE(SUM(total_price), 0) AS total FROM bookings WHERE status IN ('confirmed', 'completed')");
    res.json({
      total_fields: Number(fieldsCount.rows[0].count),
      total_bookings: Number(bookingsCount.rows[0].count),
      total_revenue: Number(revenueSum.rows[0].total)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Hàm bóc tách khoảng giờ tự do từ câu chat (VD: "9r đến 10r", "17:30 - 19:00", "tầm 8h")
function extractTimeRangeFromText(rawText) {
  const cleaned = rawText.replace(/sân\s*(5|7|11)/gi, '');
  const timeTokenRegex = /(\d{1,2})\s*(?:(h|giờ|:)\s*(rưỡi|r|\d{1,2})?|(rưỡi|r))(?=\s|$|đến|tới|\-|,|\?)/gi;
  const matches = [...cleaned.matchAll(timeTokenRegex)];
  if (matches.length === 0) return null;

  const isEveningContext = cleaned.includes('tối') || cleaned.includes('đêm') || cleaned.includes('chiều');
  const parsedPoints = matches.map(m => {
    let h = parseInt(m[1], 10);
    const minToken = (m[3] || m[4] || '').toLowerCase();
    let mins = 0;
    if (minToken === 'r' || minToken === 'rưỡi') mins = 30;
    else if (minToken && !isNaN(parseInt(minToken, 10))) mins = parseInt(minToken, 10);

    if (isEveningContext && h < 12) h += 12;
    return { h, mins, totalMins: h * 60 + mins };
  });

  const pad = n => String(n).padStart(2, '0');
  if (parsedPoints.length >= 2) {
    let p1 = parsedPoints[0];
    let p2 = parsedPoints[1];
    if (p2.totalMins > p1.totalMins + 12 * 60) {
      p1.h += 12;
      p1.totalMins += 12 * 60;
    }
    return {
      startMins: p1.totalMins,
      endMins: p2.totalMins,
      startStr: `${pad(p1.h)}:${pad(p1.mins)}`,
      endStr: `${pad(p2.h)}:${pad(p2.mins)}`,
      hasExplicitEnd: true
    };
  } else {
    const p1 = parsedPoints[0];
    const endTotal = p1.totalMins + 60;
    const endH = Math.floor(endTotal / 60);
    const endM = endTotal % 60;
    return {
      startMins: p1.totalMins,
      endMins: endTotal,
      startStr: `${pad(p1.h)}:${pad(p1.mins)}`,
      endStr: `${pad(endH)}:${pad(endM)}`,
      hasExplicitEnd: false
    };
  }
}

// 10. TRỢ LÝ AI: TRA CỨU SÂN TRỐNG & ĐẶT SÂN TỰ ĐỘNG QUA CHAT
app.post('/api/ai-chat', async (req, res) => {
  const { message, user_id } = req.body;
  const text = (message || '').toLowerCase();

  try {
    const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Ho_Chi_Minh' }));
    const pad = (n) => String(n).padStart(2, '0');
    const timeStr = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const todayISO = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const todayVN = `${pad(now.getDate())}/${pad(now.getMonth() + 1)}/${now.getFullYear()}`;

    // 1. Nhận diện ngày
    let targetISO = todayISO;
    let targetLabel = `hôm nay (${todayVN})`;

    const dateMatch = text.match(/(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{4}))?/);
    if (dateMatch) {
      const d = pad(dateMatch[1]);
      const m = pad(dateMatch[2]);
      const y = dateMatch[3] || now.getFullYear();
      targetISO = `${y}-${m}-${d}`;
      targetLabel = `ngày ${d}/${m}/${y}`;
    } else if (text.includes('ngày kia') || text.includes('ngày mốt')) {
      const dayAfter = new Date(now);
      dayAfter.setDate(dayAfter.getDate() + 2);
      targetISO = `${dayAfter.getFullYear()}-${pad(dayAfter.getMonth() + 1)}-${pad(dayAfter.getDate())}`;
      targetLabel = `ngày kia (${pad(dayAfter.getDate())}/${pad(dayAfter.getMonth() + 1)}/${dayAfter.getFullYear()})`;
    } else if (text.includes('ngày mai') || text.includes('mai')) {
      const tmr = new Date(now);
      tmr.setDate(tmr.getDate() + 1);
      targetISO = `${tmr.getFullYear()}-${pad(tmr.getMonth() + 1)}-${pad(tmr.getDate())}`;
      targetLabel = `ngày mai (${pad(tmr.getDate())}/${pad(tmr.getMonth() + 1)}/${tmr.getFullYear()})`;
    }

    // 2. Nhận diện loại sân / tên sân cụ thể
    const fieldsRes = await pool.query("SELECT * FROM fields WHERE status = 'active' ORDER BY id ASC");
    let fields = fieldsRes.rows;
    let fieldFilterNote = '';

    if (text.includes('số 2') || text.includes('mái che')) {
      fields = fields.filter(f => f.name.toLowerCase().includes('số 2'));
      fieldFilterNote = ' (<b>Sân 5 - Số 2</b>)';
    } else if (text.includes('số 1') || text.includes('cỏ nhân tạo')) {
      fields = fields.filter(f => f.name.toLowerCase().includes('số 1'));
      fieldFilterNote = ' (<b>Sân 5 - Số 1</b>)';
    } else if (text.includes('sân 7') || text.includes('san 7') || text.includes('trung tâm')) {
      fields = fields.filter(f => f.field_type.includes('7') || f.name.toLowerCase().includes('sân 7'));
      fieldFilterNote = ' (<b>Sân 7 người</b>)';
    } else if (text.includes('sân 5') || text.includes('san 5')) {
      fields = fields.filter(f => f.field_type.includes('5') || f.name.toLowerCase().includes('sân 5'));
      fieldFilterNote = ' (<b>Sân 5 người</b>)';
    } else if (text.includes('sân 11') || text.includes('san 11')) {
      fields = fields.filter(f => f.field_type.includes('11') || f.name.toLowerCase().includes('sân 11'));
      fieldFilterNote = ' (<b>Sân 11 người</b>)';
    }

    // 3. Hỏi bảng giá
    if ((text.includes('giá') || text.includes('tiền') || text.includes('bao nhiêu tiền')) && !text.includes('đặt')) {
      const priceLines = fields.map(f =>
        `• <b>${f.name}</b> (${f.field_type}): <b>${Number(f.price_per_hour).toLocaleString()}đ/giờ</b> (Tính tiền linh hoạt theo phút đá)`
      ).join('<br>');
      return res.json({
        reply: `💰 <b>Bảng giá thuê sân${fieldFilterNote}:</b><br>${priceLines}<br><br>⚡ <i>Phụ thu khung giờ tối & đêm (18:30 - 06:00): +100,000đ tiền đèn.</i>`
      });
    }

    // 4. Bóc tách khung giờ khách yêu cầu
    const timeRange = extractTimeRangeFromText(text);
    const isBookingIntent = text.includes('đặt') || text.includes('giữ sân') || text.includes('book');

    // Lấy danh sách đơn đã đặt trong ngày mục tiêu
    const bookingsRes = await pool.query(
      "SELECT field_id, time_slot FROM bookings WHERE booking_date = $1 AND status != 'cancelled' ORDER BY time_slot ASC",
      [targetISO]
    );
    const bookings = bookingsRes.rows;

    // 5. XỬ LÝ YÊU CẦU ĐẶT SÂN QUA CHAT AI
    if (isBookingIntent) {
      if (!user_id) {
        return res.json({
          reply: `🔐 Bạn vui lòng <b>đăng nhập tài khoản</b> ở màn hình chính trước khi nhờ AI đặt sân nhé!`
        });
      }
      if (!timeRange || !timeRange.hasExplicitEnd) {
        return res.json({
          reply: `⏰ Để AI đặt sân chính xác, bạn hãy ghi rõ <b>giờ bắt đầu và giờ kết thúc</b> nhé!<br>Ví dụ: <i>"Đặt sân 7 ngày mai từ 9r đến 10r"</i> hoặc <i>"Đặt sân 5 số 1 hôm nay 18:00 đến 19:30"</i>.`
        });
      }
      if (timeRange.endMins <= timeRange.startMins) {
        return res.json({ reply: `⚠️ Giờ kết thúc (${timeRange.endStr}) phải lớn hơn giờ bắt đầu (${timeRange.startStr})!` });
      }

      let chosenField = null;
      for (const f of fields) {
        const fieldBookings = bookings.filter(b => b.field_id === f.id);
        const hasConflict = fieldBookings.some(b => {
          const r = parseSlotRange(b.time_slot);
          return r && isTimeOverlap(timeRange.startMins, timeRange.endMins, r.start, r.end);
        });
        if (!hasConflict) {
          chosenField = f;
          break;
        }
      }

      if (!chosenField) {
        return res.json({
          reply: `❌ Rất tiếc, tất cả các sân phù hợp${fieldFilterNote} đều đã có người đặt trùng với khung <b>${timeRange.startStr} - ${timeRange.endStr}</b> vào <b>${targetLabel}</b>. Bạn hãy chọn khung giờ khác nhé!`
        });
      }

      const total_price = calculateBookingPrice(Number(chosenField.price_per_hour), timeRange.startMins, timeRange.endMins);
      const formattedSlot = `${timeRange.startStr} - ${timeRange.endStr}`;

      const insertRes = await pool.query(
        "INSERT INTO bookings (user_id, field_id, booking_date, time_slot, total_price, note, status) VALUES ($1, $2, $3, $4, $5, $6, 'pending') RETURNING id",
        [user_id, chosenField.id, targetISO, formattedSlot, total_price, 'Đặt tự động qua Trợ lý AI']
      );

      return res.json({
        bookingCreated: true,
        reply: `🎉 <b>ĐẶT SÂN THÀNH CÔNG QUA AI!</b><br><br>` +
               `• <b>Mã đơn:</b> #${insertRes.rows[0].id}<br>` +
               `• <b>Sân bóng:</b> ${chosenField.name} (${chosenField.field_type})<br>` +
               `• <b>Ngày đá:</b> ${targetLabel}<br>` +
               `• <b>Khung giờ:</b> <b>${formattedSlot}</b><br>` +
               `• <b>Tổng tiền:</b> <span style="color:#047857;font-weight:bold">${total_price.toLocaleString()} đ</span><br>` +
               `• <b>Trạng thái:</b> Chờ chủ sân duyệt`
      });
    }

    // 6. XỬ LÝ TRA CỨU SÂN TRỐNG
    let header = `🕒 Hiện tại là <b>${timeStr}</b> hôm nay.<br>🔎 Kết quả kiểm tra${fieldFilterNote} cho <b>${targetLabel}</b>`;
    header += timeRange ? ` khung <b>${timeRange.startStr} - ${timeRange.endStr}</b>:<br><br>` : `:<br><br>`;

    let details = [];
    for (const f of fields) {
      const fieldBookings = bookings.filter(b => b.field_id === f.id);

      if (timeRange) {
        const conflict = fieldBookings.find(b => {
          const r = parseSlotRange(b.time_slot);
          return r && isTimeOverlap(timeRange.startMins, timeRange.endMins, r.start, r.end);
        });
        if (!conflict) {
          const estPrice = calculateBookingPrice(Number(f.price_per_hour), timeRange.startMins, timeRange.endMins);
          details.push(`⚽ <b>${f.name}</b>:<br>   <span style="color:#047857">✅ <b>Còn trống</b> giờ ${timeRange.startStr} - ${timeRange.endStr} (${estPrice.toLocaleString()}đ)</span>`);
        } else {
          details.push(`⚽ <b>${f.name}</b>:<br>   <span style="color:#dc2626">❌ Bận (đã có lịch <b>${conflict.time_slot}</b>)</span>`);
        }
      } else {
        if (fieldBookings.length === 0) {
          details.push(`⚽ <b>${f.name}</b> (${f.field_type}):<br>   <span style="color:#047857">✅ <b>Trống hoàn toàn cả ngày</b> (06:00 - 23:00)</span>`);
        } else {
          const busyList = fieldBookings.map(b => b.time_slot).join(', ');
          details.push(`⚽ <b>${f.name}</b> (${f.field_type}):<br>   <span style="color:#d97706">⚠️ Đã đặt: <b>${busyList}</b></span><br>   <span style="color:#047857">✅ Các giờ còn lại đều trống</span>`);
        }
      }
    }

    const footer = timeRange
      ? `<br><br>💡 Muốn đặt luôn? Nhắn cho AI: <i>"Đặt ${fields[0]?.name || 'sân'} ${targetLabel.split(' ')[0] === 'ngày' ? targetLabel : 'hôm nay'} từ ${timeRange.startStr} đến ${timeRange.endStr}"</i>`
      : `<br><br>👉 Bạn có thể chọn giờ tự do ở form phía trên hoặc nhắn AI: <i>"Đặt sân 7 ngày mai từ 9r đến 10r"</i>!`;

    res.json({ reply: `${header}${details.join('<br>')}${footer}` });
  } catch (err) {
    res.status(500).json({ reply: 'Xin lỗi, trợ lý AI đang gặp sự cố: ' + err.message });
  }
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`SportField Backend running on port ${PORT}`);
});