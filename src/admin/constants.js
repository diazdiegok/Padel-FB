export const AUTH_KEY = "padel-fb-admin-ok";
export const HIDDEN_CATS = new Set(["S Masculina"]);
export const RANK_PATH = "src/data/ranking.json";
export const SITE_PATH = "src/data/site.json";
export const FIXTURE_PATH = "src/data/fixture.json";
/** Pendientes solo admin: no van al fixture público hasta que tengan rival. */
export const FIXTURE_PENDING_PATH = "src/data/fixture-pending.json";
export const RESULTS_PATH = "src/data/results.json";
export const PLAYOFF_PATH = "src/data/playoff.json";
export const ASCENSOS_PATH = "src/data/ascensos.json";
export const TIENDA_PATH = "src/data/tienda.json";
export const PAIRS_CONFIG_PATH = "src/data/inscripcion-parejas.json";
export const PAIRS_PATH = "src/data/parejas.json";
export const RANK_COLS = ["name", "cat", "pts", "pj", "dif", "pos", "temp"];
/** Mismo orden que src/lib/disponibilidad.js (líderes, ranking, admin). */
export const CATS = [
  "A Masculina",
  "A Femenino",
  "B Masculina",
  "B Femenino",
  "C Masculina",
  "C Femenino",
];
export const CAT_MAP = {
  "A MASC": "A Masculina",
  "A MASCULINA": "A Masculina",
  "B MASC": "B Masculina",
  "B MASCULINA": "B Masculina",
  "C MASC": "C Masculina",
  "C MASCULINA": "C Masculina",
  "A FEM": "A Femenino",
  "A FEMENINO": "A Femenino",
  "A FEMENINA": "A Femenino",
  "B FEM": "B Femenino",
  "B FEMENINO": "B Femenino",
  "B FEMENINA": "B Femenino",
  "C FEM": "C Femenino",
  "C FEMENINO": "C Femenino",
  "C FEMENINA": "C Femenino",
};
export const VENUE_MAP = {
  OPEN: "Open Padel",
  "OPEN PADEL": "Open Padel",
  AMERICAS: "Americas Padel",
  AMÉRICAS: "Americas Padel",
  "AMERICAS PADEL": "Americas Padel",
  PALERMO: "Palermo Padel",
  "PALERMO PÁDEL": "Palermo Padel",
  "PALERMO PADEL": "Palermo Padel",
  TERRAZAS: "Terrazas Padel",
  "TERRAZAS PADEL": "Terrazas Padel",
  BENGURION: "Bengurion Padel",
  "BEN GURION": "Bengurion Padel",
  "LA MANZANA": "La manzana Padel",
  "LA MANZANA PADEL": "La manzana Padel",
  MANZANA: "La manzana Padel",
};

export const SECTIONS = {
  sitio: { group: "Inicio", title: "Inicio", help: "Contacto, ciudad, texto de inicio, botón Ver playoff, sponsors del carrusel y su velocidad." },
  temporadas: {
    group: "Liga",
    title: "Temporadas",
    help: "En juego cierra la inscripción de parejas y abre la modificación de horarios. Finalizar cierra las dos. Próximamente es la inscripción.",
  },
  ranking: { group: "Liga", title: "Ranking", help: "Entrá a la temporada, corregí a mano si hace falta y publicá. La tabla se arma con las parejas inscriptas y los resultados." },
  fixture: { group: "Liga", title: "Fixture", help: "Entrá a la fecha, leé el Google Sheet (pestaña Fecha N) y armá. Los cruces sin turno exacto quedan en Pendientes, donde los cubrís con horarios cercanos, estimables o cancha vacía. Las fechas anteriores quedan en Resultados." },
  resultados: { group: "Liga", title: "Resultados", help: "Cargá el score de cada partido. Al publicar se actualiza el ranking." },
  playoff: { group: "Liga", title: "Playoff", help: "Entrá a la temporada y armá el cuadro de cada categoría. Las temporadas anteriores quedan en el historial de /playoff/. Con Editar cambiás una pareja a mano." },
  ascensos: {
    group: "Liga",
    title: "Ascensos",
    help: "Entrá a la temporada, subí o pegá (Ctrl+V) una foto y ponéle nombre. Se muestra en /ascensos/ y en el resumen de Liga.",
  },
  parejas: {
    group: "Liga",
    title: "Inscripciones de parejas",
    help: "Entrá a la temporada para ver las parejas, contactos y disponibilidad. Los textos y el cierre se editan en la temporada del sistema. WhatsApp y comprobantes nuevos aparecen al entrar o con Actualizar lista.",
  },
  horarios: {
    group: "Liga",
    title: "Modificación de horarios",
    help: "Entrá a la temporada. En la que está en juego, Usuarios tiene la clave de cada pareja y el check abre o cierra la modificación de horarios.",
  },
  sedes: { group: "Liga", title: "Sedes", help: "Complejos de la liga y la academia. Marcá dónde se muestra cada uno." },
  acadinsc: { group: "Academia", title: "Inscripciones", help: "Quienes se anotaron a las clases desde la web. El teléfono solo se ve acá. Las nuevas aparecen al entrar o con Actualizar lista." },
  academia: { group: "Academia", title: "Adultos", help: "Profes, programas y textos de las clases de adultos." },
  infantiles: { group: "Academia", title: "Infantiles", help: "Textos, sedes y horarios de las clases infantiles." },
  torneos: { group: "Torneos", title: "Torneos", help: "Listado de torneos. Si está vacío, la web muestra el aviso." },
  tienda: {
    group: "Tienda",
    title: "Tienda",
    help: "Productos con foto, título, descripción y precio. También el punto de retiro. El alias de pago es el de la inscripción.",
  },
  compras: {
    group: "Tienda",
    title: "Compras",
    help: "Pedidos que confirman en la tienda. El mail sale al correo que carga el comprador.",
  },
  visitas: {
    group: "Sistema",
    title: "Visitas",
    help: "Tráfico de la web: totales de 14 días y últimas visitas con IP (solo visibles en el admin).",
  },
  consumos: {
    group: "Sistema",
    title: "Consumos",
    help: "Cuotas separadas: Cloudflare (KV/API), Vercel (deploys) y GitHub (publish). Alertas antes de que se corte inscripción o el sitio.",
  },
};

/** Qué claves de site.json edita cada sección (live sync y borradores). */
export const SITE_FIELDS = {
  sitio: ["whatsapp", "instagram", "city", "province", "ligaIntro", "showPlayoff", "sponsors", "sponsorsSpeed"],
  temporadas: ["currentSeason", "seasons", "upcomingSeason", "seasonPhase", "seasonVenues", "scheduleOpen"],
  academia: ["academia", "staff"],
  infantiles: ["kids"],
  sedes: ["venues", "moreVenues"],
  torneos: ["torneos"],
};
