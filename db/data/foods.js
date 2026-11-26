/**
 * The starter South Indian food library. Every number is a RANGE for one household portion, from common
 * Indian food-composition tables and typical home recipes: an estimate, not a measurement. A dietitian should
 * review it, and the admin can edit any food in the console. Loaded with `npm run seed:foods` (existing foods
 * are left alone, so edits are never overwritten; add `-- --update` to replace them with this file).
 *
 * Portion `unit` is shared and translated in the app: katori (a small bowl, about 150 ml), piece, cup, glass,
 * plate, handful, ball, spoons2 (two spoons), each ("1 <food name>", for things counted one by one).
 * `oil` and `coconut` say whether how much oil or coconut was used changes the estimate.
 */

const p = (id, unit, kcal, protein) => ({ id, unit, kcal, protein });

/** [slug, category, region, diet, names, portions, { oil, coconut, notes }] */
const FOODS = [
  // ── Rice and tiffin ────────────────────────────────────────────────────────────────────────
  ['idli', 'tiffin', 'pan_south', 'veg', { en: 'Idli', ml: 'ഇഡ്ഡലി', ta: 'இட்லி', kn: 'ಇಡ್ಲಿ', te: 'ఇడ్లీ', alt: ['idly'] }, [p('each', 'each', [35, 60], [1.5, 2.5])], {}],
  ['dosa', 'tiffin', 'pan_south', 'veg', { en: 'Dosa (plain)', ml: 'ദോശ', ta: 'தோசை', kn: 'ದೋಸೆ', te: 'దోశ', alt: ['dosai'] }, [p('each', 'each', [100, 150], [2, 4])], { oil: true }],
  ['masala_dosa', 'tiffin', 'pan_south', 'veg', { en: 'Masala dosa', ml: 'മസാല ദോശ', ta: 'மசாலா தோசை', kn: 'ಮಸಾಲೆ ದೋಸೆ', te: 'మసాలా దోశ' }, [p('each', 'each', [220, 330], [4, 7])], { oil: true }],
  ['pesarattu', 'tiffin', 'andhra_telangana', 'veg', { en: 'Pesarattu (green gram dosa)', ml: 'പെസരട്ട്', ta: 'பெசரட்டு', kn: 'ಪೆಸರಟ್ಟು', te: 'పెసరట్టు' }, [p('each', 'each', [120, 180], [6, 9])], { oil: true }],
  ['uttapam', 'tiffin', 'pan_south', 'veg', { en: 'Uttapam', ml: 'ഊത്തപ്പം', ta: 'ஊத்தப்பம்', kn: 'ಊತಪ್ಪ', te: 'ఉతప్పం', alt: ['uthappam'] }, [p('each', 'each', [150, 230], [4, 7])], { oil: true }],
  ['medu_vada', 'snack', 'pan_south', 'veg', { en: 'Medu vada', ml: 'ഉഴുന്നുവട', ta: 'மெதுவடை', kn: 'ಮೆದು ವಡೆ', te: 'మినప వడ', alt: ['vada', 'ulundu vada'] }, [p('each', 'each', [120, 180], [4, 6])], { oil: true }],
  ['puttu', 'tiffin', 'kerala', 'veg', { en: 'Puttu (with coconut)', ml: 'പുട്ട്', ta: 'புட்டு', kn: 'ಪುಟ್ಟು', te: 'పుట్టు' }, [p('piece', 'piece', [150, 230], [3, 5])], { coconut: true, notes: 'One cylinder piece of about 100 g, with its coconut layer.' }],
  ['appam', 'tiffin', 'kerala', 'veg', { en: 'Appam', ml: 'അപ്പം', ta: 'ஆப்பம்', kn: 'ಅಪ್ಪಂ', te: 'అప్పం', alt: ['palappam', 'hoppers'] }, [p('each', 'each', [70, 110], [1, 2])], { coconut: true }],
  ['idiyappam', 'tiffin', 'kerala', 'veg', { en: 'Idiyappam (string hoppers)', ml: 'ഇടിയപ്പം', ta: 'இடியாப்பம்', kn: 'ಇಡಿಯಪ್ಪಂ', te: 'ఇడియప్పం', alt: ['noolputtu', 'nool puttu'] }, [p('each', 'each', [50, 75], [1, 2])], {}],
  ['upma', 'tiffin', 'pan_south', 'veg', { en: 'Upma', ml: 'ഉപ്പുമാവ്', ta: 'உப்புமா', kn: 'ಉಪ್ಪಿಟ್ಟು', te: 'ఉప్మా' }, [p('katori', 'katori', [180, 280], [4, 7])], { oil: true }],
  ['pongal', 'tiffin', 'tamil_nadu', 'veg', { en: 'Ven pongal', ml: 'പൊങ്കൽ', ta: 'வெண் பொங்கல்', kn: 'ಪೊಂಗಲ್', te: 'పొంగల్' }, [p('katori', 'katori', [200, 320], [5, 8])], { oil: true, notes: 'Ghee changes this a lot.' }],
  ['ragi_mudde', 'rice', 'karnataka', 'veg', { en: 'Ragi mudde (finger millet ball)', ml: 'റാഗി മുദ്ദ', ta: 'கேழ்வரகு களி', kn: 'ರಾಗಿ ಮುದ್ದೆ', te: 'రాగి సంగటి', alt: ['ragi ball', 'ragi sangati'] }, [p('ball', 'ball', [160, 220], [3, 5])], {}],
  ['matta_rice', 'rice', 'kerala', 'veg', { en: 'Matta rice (red rice), cooked', ml: 'മട്ട അരി ചോറ്', ta: 'சிவப்பரிசி சாதம்', kn: 'ಕೆಂಪಕ್ಕಿ ಅನ್ನ', te: 'ఎర్ర బియ్యం అన్నం', alt: ['rosematta', 'red rice'] }, [p('katori', 'katori', [170, 210], [3.5, 4.5])], {}],
  ['white_rice', 'rice', 'pan_south', 'veg', { en: 'White rice, cooked', ml: 'ചോറ്', ta: 'சாதம்', kn: 'ಅನ್ನ', te: 'అన్నం', alt: ['rice', 'choru'] }, [p('katori', 'katori', [170, 210], [3, 4])], {}],
  ['curd_rice', 'rice', 'pan_south', 'veg', { en: 'Curd rice', ml: 'തൈര് സാദം', ta: 'தயிர் சாதம்', kn: 'ಮೊಸರನ್ನ', te: 'పెరుగన్నం', alt: ['thayir sadam', 'mosaranna'] }, [p('katori', 'katori', [150, 230], [4, 7])], {}],
  ['lemon_rice', 'rice', 'pan_south', 'vegan', { en: 'Lemon rice', ml: 'നാരങ്ങ ചോറ്', ta: 'எலுமிச்சை சாதம்', kn: 'ಚಿತ್ರಾನ್ನ', te: 'నిమ్మకాయ పులిహోర', alt: ['chitranna'] }, [p('katori', 'katori', [200, 290], [4, 6])], { oil: true }],
  ['tamarind_rice', 'rice', 'pan_south', 'vegan', { en: 'Tamarind rice (puliyodarai)', ml: 'പുളി ചോറ്', ta: 'புளி சாதம்', kn: 'ಪುಳಿಯೋಗರೆ', te: 'పులిహోర', alt: ['puliyogare', 'pulihora'] }, [p('katori', 'katori', [210, 310], [4, 6])], { oil: true }],
  ['bisibelebath', 'rice', 'karnataka', 'veg', { en: 'Bisi bele bath', ml: 'ബിസിബേലാ ബാത്ത്', ta: 'பிசிபேளா பாத்', kn: 'ಬಿಸಿಬೇಳೆ ಬಾತ್', te: 'బిసిబేళా బాత్' }, [p('katori', 'katori', [200, 320], [6, 9])], { oil: true }],
  ['chicken_biryani', 'rice', 'andhra_telangana', 'non_veg', { en: 'Chicken biryani', ml: 'ചിക്കൻ ബിരിയാണി', ta: 'சிக்கன் பிரியாணி', kn: 'ಚಿಕನ್ ಬಿರಿಯಾನಿ', te: 'చికెన్ బిర్యానీ' }, [p('plate', 'plate', [450, 650], [20, 30])], { oil: true, notes: 'A plate is about 300 g with the meat.' }],
  ['tapioca', 'rice', 'kerala', 'vegan', { en: 'Tapioca, boiled (kappa)', ml: 'കപ്പ പുഴുങ്ങിയത്', ta: 'மரவள்ளிக்கிழங்கு', kn: 'ಮರಗೆಣಸು', te: 'కర్ర పెండలం', alt: ['kappa', 'cassava'] }, [p('katori', 'katori', [200, 250], [1, 2])], {}],

  // ── Bread ─────────────────────────────────────────────────────────────────────────────────
  ['chapati', 'bread', 'pan_south', 'veg', { en: 'Chapati', ml: 'ചപ്പാത്തി', ta: 'சப்பாத்தி', kn: 'ಚಪಾತಿ', te: 'చపాతీ', alt: ['roti', 'phulka'] }, [p('each', 'each', [80, 120], [3, 4])], { oil: true }],
  ['parotta', 'bread', 'pan_south', 'veg', { en: 'Parotta', ml: 'പൊറോട്ട', ta: 'பரோட்டா', kn: 'ಪರೋಟಾ', te: 'పరోటా', alt: ['porotta', 'paratha'] }, [p('each', 'each', [250, 340], [5, 7])], { oil: true }],

  // ── Curries, dals and sides ───────────────────────────────────────────────────────────────
  ['sambar', 'curry', 'pan_south', 'veg', { en: 'Sambar', ml: 'സാമ്പാർ', ta: 'சாம்பார்', kn: 'ಸಾಂಬಾರ್', te: 'సాంబారు' }, [p('katori', 'katori', [70, 130], [3, 6])], { oil: true, coconut: true }],
  ['rasam', 'curry', 'pan_south', 'vegan', { en: 'Rasam', ml: 'രസം', ta: 'ரசம்', kn: 'ರಸಂ', te: 'రసం', alt: ['saaru'] }, [p('katori', 'katori', [25, 60], [1, 2])], {}],
  ['parippu_curry', 'curry', 'kerala', 'veg', { en: 'Dal curry (parippu)', ml: 'പരിപ്പ് കറി', ta: 'பருப்பு', kn: 'ಬೇಳೆ ಸಾರು', te: 'పప్పు', alt: ['dal', 'paruppu'] }, [p('katori', 'katori', [100, 170], [6, 9])], { oil: true, coconut: true }],
  ['kadala_curry', 'curry', 'kerala', 'vegan', { en: 'Kadala curry (black chickpeas)', ml: 'കടല കറി', ta: 'கொண்டைக்கடலை குழம்பு', kn: 'ಕಡಲೆ ಕರಿ', te: 'శనగల కూర', alt: ['chana curry'] }, [p('katori', 'katori', [150, 240], [7, 11])], { oil: true, coconut: true }],
  ['avial', 'side', 'kerala', 'veg', { en: 'Avial', ml: 'അവിയൽ', ta: 'அவியல்', kn: 'ಅವಿಯಲ್', te: 'అవియల్' }, [p('katori', 'katori', [90, 170], [2, 4])], { oil: true, coconut: true }],
  ['thoran', 'side', 'kerala', 'vegan', { en: 'Thoran (vegetable with coconut)', ml: 'തോരൻ', ta: 'பொரியல்', kn: 'ಪಲ್ಯ', te: 'వేపుడు', alt: ['poriyal', 'palya'] }, [p('katori', 'katori', [70, 140], [2, 4])], { oil: true, coconut: true }],
  ['coconut_chutney', 'side', 'pan_south', 'vegan', { en: 'Coconut chutney', ml: 'തേങ്ങ ചമ്മന്തി', ta: 'தேங்காய் சட்னி', kn: 'ತೆಂಗಿನಕಾಯಿ ಚಟ್ನಿ', te: 'కొబ్బరి పచ్చడి' }, [p('spoons2', 'spoons2', [40, 90], [1, 2])], { coconut: true }],
  ['sprouts', 'side', 'pan_south', 'vegan', { en: 'Green gram, boiled (cherupayar)', ml: 'ചെറുപയർ', ta: 'பாசிப்பயறு', kn: 'ಹೆಸರುಕಾಳು', te: 'పెసలు', alt: ['moong', 'sprouts'] }, [p('katori', 'katori', [100, 150], [7, 10])], {}],

  // ── Fish, meat and eggs ───────────────────────────────────────────────────────────────────
  ['fish_curry', 'fish', 'kerala', 'non_veg', { en: 'Fish curry (Kerala style)', ml: 'മീൻ കറി', ta: 'மீன் குழம்பு', kn: 'ಮೀನು ಸಾರು', te: 'చేపల కూర', alt: ['meen curry', 'fish'] }, [p('katori', 'katori', [130, 230], [12, 20])], { oil: true, coconut: true, notes: 'One katori with one or two pieces.' }],
  ['fish_fry', 'fish', 'pan_south', 'non_veg', { en: 'Fish fry', ml: 'മീൻ വറുത്തത്', ta: 'மீன் வறுவல்', kn: 'ಮೀನು ಫ್ರೈ', te: 'చేపల వేపుడు', alt: ['meen varuthath', 'sardine fry', 'mathi'] }, [p('piece', 'piece', [150, 250], [14, 20])], { oil: true, notes: 'One medium piece of about 80 g.' }],
  ['prawn_curry', 'fish', 'kerala', 'non_veg', { en: 'Prawn curry', ml: 'ചെമ്മീൻ കറി', ta: 'இறால் குழம்பு', kn: 'ಸಿಗಡಿ ಕರಿ', te: 'రొయ్యల కూర', alt: ['chemmeen'] }, [p('katori', 'katori', [150, 250], [15, 22])], { oil: true, coconut: true }],
  ['chicken_curry', 'meat', 'pan_south', 'non_veg', { en: 'Chicken curry', ml: 'ചിക്കൻ കറി', ta: 'சிக்கன் குழம்பு', kn: 'ಚಿಕನ್ ಕರಿ', te: 'చికెన్ కూర' }, [p('katori', 'katori', [200, 320], [15, 25])], { oil: true, coconut: true, notes: 'One katori with about two pieces.' }],
  ['mutton_curry', 'meat', 'pan_south', 'non_veg', { en: 'Mutton curry', ml: 'മട്ടൺ കറി', ta: 'மட்டன் குழம்பு', kn: 'ಮಟನ್ ಕರಿ', te: 'మటన్ కూర' }, [p('katori', 'katori', [250, 380], [15, 22])], { oil: true }],
  ['beef_fry', 'meat', 'kerala', 'non_veg', { en: 'Beef fry (ularthiyathu)', ml: 'ബീഫ് ഉലർത്ത്', ta: 'மாட்டிறைச்சி வறுவல்', kn: 'ಬೀಫ್ ಫ್ರೈ', te: 'బీఫ్ ఫ్రై' }, [p('katori', 'katori', [250, 380], [20, 26])], { oil: true, coconut: true }],
  ['boiled_egg', 'egg', 'general', 'egg', { en: 'Boiled egg', ml: 'പുഴുങ്ങിയ മുട്ട', ta: 'வேகவைத்த முட்டை', kn: 'ಬೇಯಿಸಿದ ಮೊಟ್ಟೆ', te: 'ఉడికించిన గుడ్డు', alt: ['egg'] }, [p('each', 'each', [70, 85], [6, 7])], {}],
  ['omelette', 'egg', 'general', 'egg', { en: 'Omelette (1 egg)', ml: 'ഓംലെറ്റ്', ta: 'ஆம்லெட்', kn: 'ಆಮ್ಲೆಟ್', te: 'ఆమ్లెట్' }, [p('each', 'each', [100, 160], [6, 8])], { oil: true }],
  ['egg_curry', 'egg', 'pan_south', 'egg', { en: 'Egg curry (1 egg)', ml: 'മുട്ട കറി', ta: 'முட்டை குழம்பு', kn: 'ಮೊಟ್ಟೆ ಕರಿ', te: 'గుడ్డు కూర' }, [p('each', 'each', [150, 240], [7, 10])], { oil: true, coconut: true }],

  // ── Dairy and drinks ──────────────────────────────────────────────────────────────────────
  ['curd', 'dairy', 'pan_south', 'veg', { en: 'Curd (yogurt)', ml: 'തൈര്', ta: 'தயிர்', kn: 'ಮೊಸರು', te: 'పెరుగు', alt: ['dahi', 'yogurt'] }, [p('katori', 'katori', [60, 100], [3, 4])], {}],
  ['buttermilk', 'drink', 'pan_south', 'veg', { en: 'Buttermilk', ml: 'മോര്', ta: 'மோர்', kn: 'ಮಜ್ಜಿಗೆ', te: 'మజ్జిగ', alt: ['sambaram', 'chaas'] }, [p('glass', 'glass', [20, 45], [1, 2])], {}],
  ['milk', 'drink', 'general', 'veg', { en: 'Milk', ml: 'പാൽ', ta: 'பால்', kn: 'ಹಾಲು', te: 'పాలు' }, [p('glass', 'glass', [110, 150], [6, 7])], {}],
  ['tea', 'drink', 'general', 'veg', { en: 'Tea with milk and sugar', ml: 'ചായ', ta: 'டீ', kn: 'ಚಹಾ', te: 'టీ', alt: ['chai'] }, [p('cup', 'cup', [40, 90], [1, 2])], {}],
  ['filter_coffee', 'drink', 'tamil_nadu', 'veg', { en: 'Filter coffee', ml: 'കാപ്പി', ta: 'ஃபில்டர் காபி', kn: 'ಕಾಫಿ', te: 'కాఫీ', alt: ['coffee', 'kaapi'] }, [p('cup', 'cup', [50, 100], [1, 3])], {}],
  ['tender_coconut_water', 'drink', 'pan_south', 'vegan', { en: 'Tender coconut water', ml: 'ഇളനീർ', ta: 'இளநீர்', kn: 'ಎಳನೀರು', te: 'కొబ్బరి నీళ్లు', alt: ['elaneer'] }, [p('glass', 'glass', [40, 70], [0.5, 1])], {}],

  // ── Snacks, fruit and sweets ──────────────────────────────────────────────────────────────
  ['banana', 'fruit', 'general', 'vegan', { en: 'Banana', ml: 'വാഴപ്പഴം', ta: 'வாழைப்பழம்', kn: 'ಬಾಳೆಹಣ್ಣು', te: 'అరటిపండు', alt: ['pazham'] }, [p('each', 'each', [80, 110], [1, 1.5])], {}],
  ['banana_chips', 'snack', 'kerala', 'vegan', { en: 'Banana chips', ml: 'ഏത്തയ്ക്ക ഉപ്പേരി', ta: 'வாழைக்காய் சிப்ஸ்', kn: 'ಬಾಳೆಕಾಯಿ ಚಿಪ್ಸ್', te: 'అరటి చిప్స్', alt: ['upperi', 'nenthran chips'] }, [p('handful', 'handful', [140, 170], [1, 1.5])], { oil: true, coconut: true, notes: 'About 30 g.' }],
  ['groundnuts', 'snack', 'general', 'vegan', { en: 'Groundnuts (peanuts)', ml: 'കപ്പലണ്ടി', ta: 'நிலக்கடலை', kn: 'ಕಡಲೆಕಾಯಿ', te: 'వేరుశెనగ', alt: ['peanuts'] }, [p('handful', 'handful', [160, 190], [7, 8])], {}],
  ['payasam', 'sweet', 'pan_south', 'veg', { en: 'Payasam', ml: 'പായസം', ta: 'பாயசம்', kn: 'ಪಾಯಸ', te: 'పాయసం', alt: ['kheer'] }, [p('katori', 'katori', [150, 260], [3, 5])], { notes: 'A small katori of about 100 ml.' }],
];

module.exports = { FOODS };
