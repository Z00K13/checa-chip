const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const path = require('path');
const fs = require('fs');
const xlsx = require('xlsx');
const multer = require('multer');
const PDFDocument = require('pdfkit');
const { SerialPort } = require('serialport');
const { ReadlineParser } = require('@serialport/parser-readline');

const app = express();
const server = http.createServer(app);
const io = socketIo(server);

// Configurar middleware
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ============================================
// BASE DE DATOS EN MEMORIA (MEJORADA)
// ============================================
let competitors = [];
let events = [];
let distances = [];
let categories = [];
let scanHistory = [];
let todayScans = 0;
let firstScanTime = null;
let lastScanTime = null;
let activeEventId = null;
let massScannedChips = [];

// NUEVO: Sistema de estaciones múltiples
let stations = new Map(); // Map<stationId, {socketId, name, lastActivity}>
let stationReadings = new Map(); // Map<stationId, array>

// ============================================
// CONFIGURACIÓN RFID
// ============================================
let serialPort = null;
let parser = null;
let currentPort = null;
let readerConnected = false;
let availablePorts = [];
let scanMode = 'normal'; // 'normal', 'registration', 'assignment', 'verification'

// NEW: estación que inició el escaneo (para lecturas desde el puerto serial del servidor)
let currentScanStationId = null;

// ============================================
// CONFIGURACIÓN DE SUBIDA DE ARCHIVOS
// ============================================
const UPLOADS_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    console.log(`📁 Directorio de uploads creado: ${UPLOADS_DIR}`);
}

const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        cb(null, UPLOADS_DIR);
    },
    filename: function (req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const ext = path.extname(file.originalname);
        cb(null, 'bulk-upload-' + uniqueSuffix + ext);
    }
});

const fileFilter = (req, file, cb) => {
    const allowedTypes = [
        'application/vnd.ms-excel',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/octet-stream'
    ];
    
    if (allowedTypes.includes(file.mimetype) || 
        file.originalname.match(/\.(xlsx|xls)$/)) {
        cb(null, true);
    } else {
        cb(new Error('Solo se permiten archivos Excel (.xlsx, .xls)'), false);
    }
};

const upload = multer({ 
    storage: storage,
    fileFilter: fileFilter,
    limits: {
        fileSize: 10 * 1024 * 1024 // 10MB máximo
    }
});

// Middleware para manejar errores de multer
const handleUploadError = (err, req, res, next) => {
    if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
            return res.status(400).json({ 
                success: false, 
                message: 'El archivo es demasiado grande (máximo 10MB)' 
            });
        }
        return res.status(400).json({ 
            success: false, 
            message: `Error al subir archivo: ${err.message}` 
        });
    } else if (err) {
        return res.status(400).json({ 
            success: false, 
            message: err.message 
        });
    }
    next();
};

// ============================================
// FUNCIONES AUXILIARES MEJORADAS
// ============================================

function extractTagIdFromIPICO(rawData) {
    const cleanData = rawData.trim();
    
    // Formato IPICO específico: 48 bits (12 caracteres hex) en posiciones 4-15
    if (cleanData.length >= 16) {
        const tagId = cleanData.substring(4, 16).toUpperCase();
        
        if (/^[0-9A-F]{12}$/.test(tagId)) {
            console.log(`🔍 IPICO Tag ID extraído: ${tagId} (de: ${cleanData})`);
            return tagId;
        }
    }
    
    // Intentar otros formatos comunes
    const hexMatch = cleanData.match(/^[0-9A-Fa-f]{8,16}$/);
    if (hexMatch) {
        return hexMatch[0].toUpperCase();
    }
    
    const digitMatch = cleanData.match(/^\d{8,12}$/);
    if (digitMatch) {
        return digitMatch[0];
    }
    
    return null;
}

function loadBackupData() {
    try {
        if (fs.existsSync('backup_data.json')) {
            const backupData = JSON.parse(fs.readFileSync('backup_data.json', 'utf8'));
            competitors = backupData.competitors || competitors;
            events = backupData.events || events;
            distances = backupData.distances || distances;
            categories = backupData.categories || categories;
            activeEventId = backupData.activeEventId || activeEventId;
            massScannedChips = backupData.massScannedChips || massScannedChips;
            console.log('✅ Datos de respaldo cargados correctamente');
        }
    } catch (error) {
        console.error('❌ Error cargando datos de respaldo:', error);
    }
}

function generateDetailedReport(eventId = null) {
    try {
        const eventCompetitors = eventId ? 
            competitors.filter(c => c.eventId === eventId) : 
            competitors;
        
        const report = {
            generatedAt: new Date().toISOString(),
            totalCompetitors: eventCompetitors.length,
            totalScanned: eventCompetitors.filter(c => c.scanned).length,
            totalPending: eventCompetitors.filter(c => !c.scanned).length,
            scanRate: eventCompetitors.length > 0 ? 
                (eventCompetitors.filter(c => c.scanned).length / eventCompetitors.length * 100).toFixed(2) + '%' : '0%',
            
            byDistance: {},
            byCategory: {},
            byGender: {
                Masculino: 0,
                Femenino: 0,
                Mixto: 0
            },
            
            scanTimeline: scanHistory.slice(0, 50).map(scan => ({
                time: scan.timestamp,
                chipId: scan.chipId,
                competitor: scan.competitor
            })),
            
            topTeams: {},
            topCities: {}
        };

        eventCompetitors.forEach(comp => {
            // Estadísticas por distancia
            if (!report.byDistance[comp.distanceName]) {
                report.byDistance[comp.distanceName] = { total: 0, scanned: 0 };
            }
            report.byDistance[comp.distanceName].total++;
            if (comp.scanned) report.byDistance[comp.distanceName].scanned++;

            // Estadísticas por categoría
            if (!report.byCategory[comp.categoryName]) {
                report.byCategory[comp.categoryName] = { total: 0, scanned: 0 };
            }
            report.byCategory[comp.categoryName].total++;
            if (comp.scanned) report.byCategory[comp.categoryName].scanned++;

            // Estadísticas por género
            if (comp.gender && report.byGender[comp.gender] !== undefined) {
                report.byGender[comp.gender]++;
            }

            // Top equipos
            if (comp.team) {
                if (!report.topTeams[comp.team]) report.topTeams[comp.team] = 0;
                report.topTeams[comp.team]++;
            }

            // Top ciudades
            if (comp.city) {
                if (!report.topCities[comp.city]) report.topCities[comp.city] = 0;
                report.topCities[comp.city]++;
            }
        });

        return report;
    } catch (error) {
        console.error('❌ Error generando reporte:', error);
        return null;
    }
}

function searchCompetitors(searchCriteria) {
    return competitors.filter(comp => {
        let matches = true;
        
        if (searchCriteria.name && !comp.name.toLowerCase().includes(searchCriteria.name.toLowerCase())) {
            matches = false;
        }
        
        if (searchCriteria.lastName && !comp.lastName.toLowerCase().includes(searchCriteria.lastName.toLowerCase())) {
            matches = false;
        }
        
        if (searchCriteria.competitorNumber && !comp.competitorNumber.includes(searchCriteria.competitorNumber)) {
            matches = false;
        }
        
        if (searchCriteria.chipId && comp.chipId !== searchCriteria.chipId) {
            matches = false;
        }
        
        if (searchCriteria.team && !comp.team.toLowerCase().includes(searchCriteria.team.toLowerCase())) {
            matches = false;
        }
        
        if (searchCriteria.city && !comp.city.toLowerCase().includes(searchCriteria.city.toLowerCase())) {
            matches = false;
        }
        
        if (searchCriteria.distanceId && comp.distanceId != searchCriteria.distanceId) {
            matches = false;
        }
        
        if (searchCriteria.categoryId && comp.categoryId != searchCriteria.categoryId) {
            matches = false;
        }
        
        if (searchCriteria.scanned !== undefined && comp.scanned !== searchCriteria.scanned) {
            matches = false;
        }
        
        if (searchCriteria.eventId && comp.eventId != searchCriteria.eventId) {
            matches = false;
        }
        
        return matches;
    });
}

function importBulkData(filePath) {
    try {
        console.log(`📥 Importando datos masivos desde: ${filePath}`);
        
        if (!fs.existsSync(filePath)) {
            console.error('❌ Archivo no encontrado:', filePath);
            return 0;
        }

        const workbook = xlsx.readFile(filePath);
        const sheetName = workbook.SheetNames[0];
        const data = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName]);
        
        console.log(`📊 Datos leídos del Excel: ${data.length} registros`);

        let importedCount = 0;
        const maxId = competitors.length > 0 ? Math.max(...competitors.map(c => c.id)) : 0;

        data.forEach((item, index) => {
            let eventId = activeEventId;
            let eventName = events.find(e => e.id === activeEventId)?.name || 'Evento Principal';
            
            // Buscar o crear distancia
            let distanceId = 1;
            let distanceName = '5K';
            if (item.Distancia) {
                const distance = distances.find(d => d.name === item.Distancia && d.eventId === activeEventId);
                if (distance) {
                    distanceId = distance.id;
                    distanceName = distance.name;
                } else {
                    // Crear nueva distancia
                    const newDistance = {
                        id: distances.length > 0 ? Math.max(...distances.map(d => d.id)) + 1 : 1,
                        eventId: activeEventId,
                        eventName: eventName,
                        name: item.Distancia.toString().trim(),
                        createdAt: new Date().toISOString()
                    };
                    distances.push(newDistance);
                    distanceId = newDistance.id;
                    distanceName = newDistance.name;
                    console.log(`✅ Distancia creada: ${distanceName}`);
                }
            }

            // Buscar o crear categoría
            let categoryId = 1;
            let categoryName = 'General';
            if (item.Categoría) {
                const category = categories.find(c => 
                    c.name === item.Categoría && 
                    distances.find(d => d.id === c.distanceId && d.eventId === activeEventId)
                );
                if (category) {
                    categoryId = category.id;
                    categoryName = category.name;
                } else {
                    // Crear nueva categoría
                    const newCategory = {
                        id: categories.length > 0 ? Math.max(...categories.map(c => c.id)) + 1 : 1,
                        distanceId: distanceId,
                        name: item.Categoría.toString().trim(),
                        minAge: item.Edad ? parseInt(item.Edad) - 5 : 0,
                        maxAge: item.Edad ? parseInt(item.Edad) + 5 : 100,
                        gender: item.Sexo || 'Mixto',
                        ageReferenceDate: new Date().toISOString().split('T')[0]
                    };
                    categories.push(newCategory);
                    categoryId = newCategory.id;
                    categoryName = newCategory.name;
                    console.log(`✅ Categoría creada: ${categoryName}`);
                }
            }

            const newCompetitor = {
                id: maxId + index + 1,
                name: item.Nombre || '',
                lastName: item.Apellidos || '',
                birthDate: item['Fecha Nacimiento'] || null,
                age: parseInt(item.Edad) || 0,
                competitorNumber: item.Número || item['Número Competidor'] || `C${maxId + index + 1}`,
                eventId: eventId,
                eventName: eventName,
                distanceId: distanceId,
                distanceName: distanceName,
                categoryId: categoryId,
                categoryName: categoryName,
                gender: item.Sexo || 'Mixto',
                team: item.Equipo || '',
                city: item.Ciudad || '',
                tags: item.Etiquetas ? 
                          String(item['Etiqueta']).split(',').map(tag => tag.trim()).filter(tag => tag) : [],
                chipId: null,
                scanned: false,
                createdAt: new Date().toISOString()
            };

            competitors.push(newCompetitor);
            importedCount++;
            console.log(`✅ Competidor importado: ${newCompetitor.competitorNumber} - ${newCompetitor.name} ${newCompetitor.lastName}`);
        });

        saveAllData();
        console.log(`✅ ${importedCount} competidores importados correctamente`);
        return importedCount;
    } catch (error) {
        console.error('❌ Error importando datos masivos:', error);
        return 0;
    }
}

function exportData(format, eventId = null) {
    try {
        const eventCompetitors = eventId ? 
            competitors.filter(c => c.eventId === eventId) : 
            competitors;
        
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        let filename = '';
        
        if (format === 'excel') {
            filename = `competidores_export_${timestamp}.xlsx`;
            saveToExcel(filename, eventCompetitors);
        } else if (format === 'json') {
            filename = `competidores_export_${timestamp}.json`;
            fs.writeFileSync(filename, JSON.stringify(eventCompetitors, null, 2));
        } else if (format === 'csv') {
            filename = `competidores_export_${timestamp}.csv`;
            const csvData = eventCompetitors.map(comp => ({
                ID: comp.id,
                'Número Competidor': comp.competitorNumber,
                Nombre: comp.name,
                Apellidos: comp.lastName,
                'Fecha Nacimiento': comp.birthDate,
                Edad: comp.age,
                'ID Evento': comp.eventId,
                Evento: comp.eventName,
                'ID Distancia': comp.distanceId,
                Distancia: comp.distanceName,
                'ID Categoría': comp.categoryId,
                Categoría: comp.categoryName,
                Sexo: comp.gender,
                Equipo: comp.team,
                Ciudad: comp.city,
                Etiquetas: comp.tags ? comp.tags.join(', ') : '',
                ChipID: comp.chipId || '',
                Escaneado: comp.scanned ? 'Sí' : 'No',
                'Último Escaneo': comp.lastScanned || ''
            }));
            
            const worksheet = xlsx.utils.json_to_sheet(csvData);
            const workbook = xlsx.utils.book_new();
            xlsx.utils.book_append_sheet(workbook, worksheet, 'Competidores');
            xlsx.writeFile(workbook, filename);
        }
        
        console.log(`✅ Datos exportados: ${filename}`);
        return filename;
    } catch (error) {
        console.error('❌ Error exportando datos:', error);
        return null;
    }
}

function saveToExcel(filename, competitorsData = null) {
    try {
        const dataToSave = competitorsData || competitors;
        const data = dataToSave.map(competitor => ({
            ID: competitor.id,
            'Número Competidor': competitor.competitorNumber,
            Nombre: competitor.name,
            Apellidos: competitor.lastName,
            'Fecha Nacimiento': competitor.birthDate,
            Edad: competitor.age,
            'ID Evento': competitor.eventId,
            Evento: competitor.eventName,
            'ID Distancia': competitor.distanceId,
            Distancia: competitor.distanceName,
            'ID Categoría': competitor.categoryId,
            Categoría: competitor.categoryName,
            Sexo: competitor.gender,
            Equipo: competitor.team,
            Ciudad: competitor.city,
            Etiquetas: competitor.tags ? competitor.tags.join(', ') : '',
            ChipID: competitor.chipId || '',
            Escaneado: competitor.scanned ? 'Sí' : 'No',
            'Último Escaneo': competitor.lastScanned || ''
        }));

        const workbook = xlsx.utils.book_new();
        const worksheet = xlsx.utils.json_to_sheet(data);
        xlsx.utils.book_append_sheet(workbook, worksheet, 'Competidores');
        xlsx.writeFile(workbook, filename);
        
        console.log(`✅ Datos guardados en Excel: ${filename}`);
        return true;
    } catch (error) {
        console.error('❌ Error guardando datos en Excel:', error);
        return false;
    }
}

function syncUnassignedChips() {
    const unassignedChips = [];
    const assignedChips = competitors.filter(c => c.chipId).map(c => c.chipId);
    
    scanHistory.forEach(scan => {
        if (!assignedChips.includes(scan.chipId) && !unassignedChips.includes(scan.chipId)) {
            unassignedChips.push({
                chipId: scan.chipId,
                firstSeen: scan.timestamp,
                lastSeen: scan.timestamp,
                scanCount: 1
            });
        }
    });
    
    return unassignedChips;
}

function addMassScannedChip(chipId) {
    if (!massScannedChips.includes(chipId)) {
        massScannedChips.push(chipId);
        saveBackupData();
        console.log(`✅ Chip agregado a escaneo masivo: ${chipId}`);
        return true;
    }
    return false;
}

function assignMassChips() {
    let assignedCount = 0;
    const competitorsWithoutChip = competitors.filter(c => !c.chipId && c.eventId === activeEventId);
    
    competitorsWithoutChip.sort((a, b) => {
        const numA = parseInt(a.competitorNumber) || 0;
        const numB = parseInt(b.competitorNumber) || 0;
        return numA - numB;
    });
    
    for (let i = 0; i < Math.min(massScannedChips.length, competitorsWithoutChip.length); i++) {
        const chipId = massScannedChips[i];
        const competitor = competitorsWithoutChip[i];
        
        if (chipId && competitor) {
            competitor.chipId = chipId;
            competitor.scanned = true;
            competitor.lastScanned = new Date().toISOString();
            assignedCount++;
            console.log(`✅ Chip ${chipId} asignado a ${competitor.competitorNumber} - ${competitor.name}`);
        }
    }
    
    if (assignedCount > 0) {
        massScannedChips = massScannedChips.slice(assignedCount);
        saveAllData();
        console.log(`✅ ${assignedCount} chips asignados masivamente`);
    }
    
    return assignedCount;
}

function findCompetitorByNumber(competitorNumber) {
    return competitors.find(c => c.competitorNumber === competitorNumber && c.eventId === activeEventId);
}

// FUNCIÓN NUEVA: Buscar siguiente competidor sin chip
function findNextCompetitorWithoutChip(eventId) {
    if (!eventId) return null;
    
    const competitorsWithoutChip = competitors
        .filter(c => c.eventId === eventId && !c.chipId)
        .sort((a, b) => {
            const numA = parseInt(a.competitorNumber) || 0;
            const numB = parseInt(b.competitorNumber) || 0;
            return numA - numB;
        });
    
    return competitorsWithoutChip.length > 0 ? competitorsWithoutChip[0] : null;
}

// FUNCIÓN NUEVA: Obtener estadísticas de verificación
function getVerificationStats(eventId = null) {
    const eventCompetitors = eventId ? 
        competitors.filter(c => c.eventId === eventId) : 
        activeEventId ? competitors.filter(c => c.eventId === activeEventId) : [];
    
    const total = eventCompetitors.length;
    const verified = eventCompetitors.filter(c => c.scanned).length;
    const notVerified = total - verified;
    const withChip = eventCompetitors.filter(c => c.chipId).length;
    const withoutChip = total - withChip;
    
    return {
        total,
        verified,
        notVerified,
        withChip,
        withoutChip,
        verificationRate: total > 0 ? ((verified / total) * 100).toFixed(2) + '%' : '0%'
    };
}

// FUNCIÓN MEJORADA: Asignar chip automáticamente al siguiente competidor sin chip
function assignChipAutomatically(chipId, stationId = null) {
    if (!activeEventId) {
        return { 
            success: false, 
            message: 'No hay evento activo seleccionado',
            code: 'NO_EVENT'
        };
    }
    
    // ✅ LIMPIAR el chipId ANTES de cualquier comparación
    const cleanChipId = chipId.trim().toUpperCase();
    
    // ✅ Verificar si el chip ya está asignado (comparar solo el chipId limpio, SIN timestamp)
    const existingAssignment = competitors.find(c => {
        if (!c.chipId) return false;
        return c.chipId.trim().toUpperCase() === cleanChipId;
    });
    
    if (existingAssignment) {
        return { 
            success: false, 
            message: `El chip ${cleanChipId} ya está asignado a ${existingAssignment.competitorNumber} - ${existingAssignment.name} ${existingAssignment.lastName}`,
            competitor: existingAssignment,
            code: 'ALREADY_ASSIGNED'
        };
    }
    
    // Buscar siguiente competidor sin chip EN EL EVENTO ACTIVO
    const nextCompetitor = findNextCompetitorWithoutChip(activeEventId);
    
    if (!nextCompetitor) {
        return { 
            success: false, 
            message: 'No hay competidores sin chip en el evento activo',
            code: 'NO_UNASSIGNED'
        };
    }
    
    // ✅ Asignar el chip (GUARDAR LIMPIO, SIN TIMESTAMP)
    nextCompetitor.chipId = cleanChipId;
    nextCompetitor.scanned = true;
    nextCompetitor.lastScanned = new Date().toISOString();
    nextCompetitor.updatedAt = new Date().toISOString();
    
    console.log(`✅ Chip ${cleanChipId} asignado automáticamente a: ${nextCompetitor.competitorNumber} - ${nextCompetitor.name} ${nextCompetitor.lastName}`);
    
    // ✅ Agregar a historial de escaneos (SOLO CHIPID Y COMPETIDOR, SIN DUPLICACIÓN)
    const scanRecord = {
        chipId: cleanChipId,  // ✅ GUARDAR LIMPIO
        competitor: `${nextCompetitor.name} ${nextCompetitor.lastName}`,
        competitorNumber: nextCompetitor.competitorNumber,
        time: new Date().toLocaleTimeString(),
        timestamp: new Date().toISOString(),
        type: 'assignment',
        stationId: stationId || 'unknown'
    };
    
    // ✅ EVITAR DUPLICADOS: Solo agregar si no existe un registro idéntico reciente
    const recentDuplicate = scanHistory.find(scan => 
        scan.chipId === cleanChipId && 
        scan.type === 'assignment' &&
        (new Date() - new Date(scan.timestamp)) < 2000  // Menos de 2 segundos
    );
    
    if (!recentDuplicate) {
        scanHistory.unshift(scanRecord);
    }
    
    // Agregar a lecturas de estación si existe
    if (stationId && stationReadings.has(stationId)) {
        const readings = stationReadings.get(stationId);
        readings.unshift({
            ...scanRecord,
            status: 'Asignado'
        });
        if (readings.length > 100) readings.pop();
        stationReadings.set(stationId, readings);
    }
    
    saveAllData();
    
    return { 
        success: true, 
        message: `Chip ${cleanChipId} asignado a ${nextCompetitor.competitorNumber}`,
        competitor: nextCompetitor,
        code: 'SUCCESS'
    };
}

// FUNCIÓN MEJORADA: Verificar datos del competidor por chip (marcar como verificado)
function verifyChipData(chipId, stationId = null) {
    // ✅ LIMPIAR el chipId ANTES de cualquier comparación
    const cleanChipId = chipId.trim().toUpperCase();
    
    if (!activeEventId) {
        return {
            found: false,
            message: 'No hay evento activo seleccionado',
            code: 'NO_EVENT'
        };
    }
    
    // ✅ Buscar competidor por chipId limpio (SIN TIMESTAMP)
    const competitor = competitors.find(c => {
        if (!c.chipId) return false;
        return c.chipId.trim().toUpperCase() === cleanChipId;
    });
    
    if (!competitor) {
        return {
            found: false,
            message: 'Chip no asignado a ningún competidor',
            chipId: cleanChipId,
            code: 'NOT_FOUND'
        };
    }
    
    // Verificar si el competidor pertenece al evento activo
    if (competitor.eventId !== activeEventId) {
        const event = events.find(e => e.id === competitor.eventId);
        return {
            found: true,
            wrongEvent: true,
            chipId: cleanChipId,
            competitor: competitor,
            eventName: event ? event.name : 'Evento desconocido',
            message: `Este chip pertenece al evento: ${event ? event.name : 'Evento desconocido'}`,
            code: 'WRONG_EVENT'
        };
    }
    
    // ✅ MARCAR COMO VERIFICADO (ESCANEADO) si no lo estaba
    let wasAlreadyScanned = competitor.scanned;
    if (!competitor.scanned) {
        competitor.scanned = true;
        competitor.lastScanned = new Date().toISOString();
    }
    
    // ✅ Agregar a historial de escaneos (SOLO CHIPID Y COMPETIDOR, SIN DUPLICACIÓN)
    const scanRecord = {
        chipId: cleanChipId,  // ✅ GUARDAR LIMPIO
        competitor: `${competitor.name} ${competitor.lastName}`,
        competitorNumber: competitor.competitorNumber,
        time: new Date().toLocaleTimeString(),
        timestamp: new Date().toISOString(),
        type: 'verification',
        stationId: stationId || 'unknown',
        wasAlreadyScanned: wasAlreadyScanned
    };
    
    // ✅ EVITAR DUPLICADOS: Solo agregar si no existe un registro idéntico reciente
    const recentDuplicate = scanHistory.find(scan => 
        scan.chipId === cleanChipId && 
        scan.type === 'verification' &&
        (new Date() - new Date(scan.timestamp)) < 2000  // Menos de 2 segundos
    );
    
    if (!recentDuplicate) {
        scanHistory.unshift(scanRecord);
    }
    
    // Agregar a lecturas de estación si existe
    if (stationId && stationReadings.has(stationId)) {
        const readings = stationReadings.get(stationId);
        readings.unshift({
            ...scanRecord,
            status: wasAlreadyScanned ? 'Ya verificado' : 'Verificado'
        });
        if (readings.length > 100) readings.pop();
        stationReadings.set(stationId, readings);
    }
    
    if (!wasAlreadyScanned) {
        todayScans++;
        if (!firstScanTime) firstScanTime = new Date().toISOString();
        lastScanTime = new Date().toISOString();
    }
    
    saveAllData();
    
    console.log(`✅ Competidor verificado: ${competitor.competitorNumber} - ${competitor.name} ${competitor.lastName}`);
    
    return {
        found: true,
        chipId: cleanChipId,  // ✅ Devolver limpio
        competitor: competitor,
        message: wasAlreadyScanned ? 'Competidor ya estaba verificado' : 'Competidor encontrado y verificado',
        wasAlreadyScanned: wasAlreadyScanned,
        code: 'FOUND'
    };
}

// ============================================
// FUNCIONES PARA CARGA MASIVA DESDE EXCEL
// ============================================

async function processBulkUpload(filePath) {
    try {
        console.log(`📊 Procesando archivo: ${filePath}`);
        
        if (!fs.existsSync(filePath)) {
            console.error('❌ Archivo no encontrado:', filePath);
            return 0;
        }

        const workbook = xlsx.readFile(filePath, { cellDates: true });
        const sheetName = workbook.SheetNames[0];
        const data = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName], {
            raw: false,
            dateNF: 'yyyy-mm-dd',
            defval: ''
        });
        
        console.log(`📈 Registros encontrados: ${data.length}`);

        if (data.length === 0) {
            console.warn('⚠️ El archivo está vacío o no tiene datos');
            // Limpiar archivo
            fs.unlinkSync(filePath);
            return 0;
        }

        // Verificar columnas mínimas requeridas
        const firstRow = data[0];
        const requiredColumns = ['Número', 'Nombre', 'Apellidos'];
        const missingColumns = requiredColumns.filter(col => !Object.keys(firstRow).includes(col));
        
        if (missingColumns.length > 0) {
            console.error(`❌ Columnas requeridas faltantes: ${missingColumns.join(', ')}`);
            console.log('📋 Columnas encontradas:', Object.keys(firstRow));
            // Limpiar archivo
            fs.unlinkSync(filePath);
            return 0;
        }

        let importedCount = 0;
        const eventId = activeEventId;
        const event = events.find(e => e.id === eventId);
        
        if (!event) {
            console.error('❌ Evento activo no encontrado');
            // Limpiar archivo
            fs.unlinkSync(filePath);
            return 0;
        }

        const existingCompetitors = competitors.filter(c => c.eventId === eventId);
        const existingNumbers = new Set(existingCompetitors.map(c => c.competitorNumber));
        
        // Generar ID máximo
        const maxId = competitors.length > 0 ? Math.max(...competitors.map(c => c.id)) : 0;

        for (let i = 0; i < data.length; i++) {
            const row = data[i];
            
            try {
                // Validar datos básicos
                if (!row['Número'] || !row['Nombre'] || !row['Apellidos']) {
                    console.warn(`⚠️ Fila ${i + 2}: Datos incompletos, omitiendo`);
                    continue;
                }

                const competitorNumber = String(row['Número']).trim();
                
                // Verificar si ya existe
                if (existingNumbers.has(competitorNumber)) {
                    console.warn(`⚠️ Número ${competitorNumber} ya existe, omitiendo`);
                    continue;
                }

                // Buscar o crear distancia
                let distanceId = 1;
                let distanceName = '5K';
                if (row['Distancia']) {
                    const distance = distances.find(d => 
                        d.eventId === eventId && 
                        d.name.toLowerCase().includes(row['Distancia'].toString().toLowerCase())
                    );
                    if (distance) {
                        distanceId = distance.id;
                        distanceName = distance.name;
                    } else {
                        // Crear distancia si no existe
                        const newDistance = {
                            id: distances.length > 0 ? Math.max(...distances.map(d => d.id)) + 1 : 1,
                            eventId: eventId,
                            eventName: event.name,
                            name: row['Distancia'].toString().trim(),
                            createdAt: new Date().toISOString()
                        };
                        distances.push(newDistance);
                        distanceId = newDistance.id;
                        distanceName = newDistance.name;
                        console.log(`✅ Distancia creada: ${distanceName}`);
                    }
                }

                // Buscar o crear categoría
                let categoryId = 1;
                let categoryName = 'General';
                if (row['Categoría']) {
                    const category = categories.find(c => 
                        c.name === row['Categoría'] && 
                        distances.find(d => d.id === c.distanceId && d.eventId === activeEventId)
                    );
                    if (category) {
                        categoryId = category.id;
                        categoryName = category.name;
                    } else {
                        // Crear nueva categoría
                        const newCategory = {
                            id: categories.length > 0 ? Math.max(...categories.map(c => c.id)) + 1 : 1,
                            distanceId: distanceId,
                            name: row['Categoría'].toString().trim(),
                            minAge: row['Edad'] ? parseInt(row['Edad']) - 5 : 0,
                            maxAge: row['Edad'] ? parseInt(row['Edad']) + 5 : 100,
                            gender: row['Sexo'] || 'Mixto',
                            ageReferenceDate: new Date().toISOString().split('T')[0]
                        };
                        categories.push(newCategory);
                        categoryId = newCategory.id;
                        categoryName = newCategory.name;
                        console.log(`✅ Categoría creada: ${categoryName}`);
                    }
                }

                // Calcular edad si hay fecha de nacimiento
                let age = 0;
                let birthDate = null;
                if (row['Fecha Nacimiento']) {
                    try {
                        birthDate = new Date(row['Fecha Nacimiento']);
                        if (!isNaN(birthDate.getTime())) {
                            // Formatear a YYYY-MM-DD
                            birthDate = birthDate.toISOString().split('T')[0];
                            
                            // Calcular edad (aproximada)
                            const today = new Date();
                            const birth = new Date(birthDate);
                            age = today.getFullYear() - birth.getFullYear();
                            const monthDiff = today.getMonth() - birth.getMonth();
                            if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < birth.getDate())) {
                                age--;
                            }
                        }
                    } catch (e) {
                        console.warn(`⚠️ Error calculando edad para fila ${i + 2}:`, e.message);
                        age = parseInt(row['Edad']) || 0;
                    }
                } else if (row['Edad']) {
                    age = parseInt(row['Edad']) || 0;
                }

                // Crear nuevo competidor
                const newCompetitor = {
                    id: maxId + importedCount + 1,
                    name: String(row['Nombre']).trim(),
                    lastName: String(row['Apellidos']).trim(),
                    birthDate: birthDate,
                    age: age,
                    competitorNumber: competitorNumber,
                    eventId: eventId,
                    eventName: event.name,
                    distanceId: distanceId,
                    distanceName: distanceName,
                    categoryId: categoryId,
                    categoryName: categoryName,
                    gender: (row['Sexo'] || '').trim() || 'Mixto',
                    team: (row['Equipo'] || '').trim() || 'Sin equipo',
                    city: (row['Ciudad'] || '').trim() || 'Sin ciudad',
                    tags: row['Etiqueta'] ? 
                          String(row['Etiqueta']).split(',').map(tag => tag.trim()).filter(tag => tag) : [],
                    chipId: (row['ChipID'] || '').trim() || null,
                    scanned: false,
                    createdAt: new Date().toISOString()
                };

                competitors.push(newCompetitor);
                existingNumbers.add(competitorNumber);
                importedCount++;
                
                console.log(`✅ ${i + 1}/${data.length}: ${competitorNumber} - ${newCompetitor.name} ${newCompetitor.lastName}`);

            } catch (rowError) {
                console.error(`❌ Error en fila ${i + 2}:`, rowError.message);
            }
        }

        if (importedCount > 0) {
            saveAllData();
            console.log(`✅ ${importedCount}/${data.length} competidores importados exitosamente`);
        } else {
            console.warn('⚠️ No se importaron competidores. Verifique el formato del archivo.');
        }

        // Limpiar archivo temporal
        try {
            fs.unlinkSync(filePath);
            console.log(`🗑️ Archivo temporal eliminado: ${filePath}`);
        } catch (cleanupError) {
            console.warn('⚠️ No se pudo eliminar archivo temporal:', cleanupError.message);
        }

        return importedCount;

    } catch (error) {
        console.error('❌ Error procesando upload masivo:', error);
        // Intentar limpiar archivo en caso de error
        try {
            if (fs.existsSync(filePath)) {
                fs.unlinkSync(filePath);
            }
        } catch (cleanupError) {
            // Ignorar error de limpieza
        }
        return 0;
    }
}

// ============================================
// FUNCIONES DE VERIFICACIÓN DE INTEGRIDAD
// ============================================

function checkEventMissing(eventCompetitors) {
    const issues = eventCompetitors.filter(c => !c.eventId || c.eventId === '');
    return {
        name: 'Competidores sin evento asignado',
        count: issues.length,
        issues: issues.map(c => ({
            id: c.id,
            competitorNumber: c.competitorNumber,
            name: c.name,
            lastName: c.lastName,
            description: 'No tiene evento asignado'
        }))
    };
}

function checkSexMissing(eventCompetitors) {
    const issues = eventCompetitors.filter(c => !c.gender || c.gender.trim() === '');
    return {
        name: 'Competidores sin sexo definido',
        count: issues.length,
        issues: issues.map(c => ({
            id: c.id,
            competitorNumber: c.competitorNumber,
            name: c.name,
            lastName: c.lastName,
            description: 'No tiene género definido'
        }))
    };
}

function checkAgeGroupMissing(eventCompetitors, eventId) {
    const issues = eventCompetitors.filter(competitor => {
        const competitorCategories = categories.filter(cat => {
            const distance = distances.find(d => d.id === cat.distanceId);
            return distance && 
                   distance.eventId === parseInt(eventId) && 
                   cat.id === competitor.distanceId;
        });
        
        const validCategory = competitorCategories.find(cat => {
            const age = competitor.age || 0;
            return age >= cat.minAge && age <= cat.maxAge && 
                   (cat.gender === 'Mixto' || cat.gender === competitor.gender);
        });
        
        return !validCategory;
    });
    
    return {
        name: 'Competidores sin grupo etario válido',
        count: issues.length,
        issues: issues.map(c => ({
            id: c.id,
            competitorNumber: c.competitorNumber,
            name: c.name,
            lastName: c.lastName,
            age: c.age,
            gender: c.gender,
            categoryName: c.categoryName,
            description: `Edad ${c.age} no corresponde a categoría ${c.categoryName}`
        }))
    };
}

function checkBibDuplicate(eventCompetitors) {
    const numberCounts = {};
    eventCompetitors.forEach(c => {
        const num = c.competitorNumber;
        numberCounts[num] = (numberCounts[num] || 0) + 1;
    });
    
    const duplicateNumbers = Object.keys(numberCounts).filter(num => numberCounts[num] > 1);
    const issues = eventCompetitors.filter(c => duplicateNumbers.includes(c.competitorNumber));
    
    return {
        name: 'Números de competidor duplicados',
        count: issues.length,
        issues: issues.map(c => ({
            id: c.id,
            competitorNumber: c.competitorNumber,
            name: c.name,
            lastName: c.lastName,
            description: `Número ${c.competitorNumber} duplicado (${numberCounts[c.competitorNumber]} veces)`
        }))
    };
}

function checkChipMissing(eventCompetitors) {
    const issues = eventCompetitors.filter(c => !c.chipId || c.chipId.trim() === '');
    return {
        name: 'Competidores sin chip asignado',
        count: issues.length,
        issues: issues.map(c => ({
            id: c.id,
            competitorNumber: c.competitorNumber,
            name: c.name,
            lastName: c.lastName,
            description: 'No tiene chip RFID asignado'
        }))
    };
}

function checkAgeDOBInconsistent(eventCompetitors) {
    const issues = eventCompetitors.filter(c => {
        if (!c.birthDate) return false;
        const birthDate = new Date(c.birthDate);
        const today = new Date();
        let calculatedAge = today.getFullYear() - birthDate.getFullYear();
        const monthDiff = today.getMonth() - birthDate.getMonth();
        if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < birthDate.getDate())) {
            calculatedAge--;
        }
        return Math.abs(calculatedAge - (c.age || 0)) > 1;
    });
    
    return {
        name: 'Inconsistencia entre edad y fecha de nacimiento',
        count: issues.length,
        issues: issues.map(c => ({
            id: c.id,
            competitorNumber: c.competitorNumber,
            name: c.name,
            lastName: c.lastName,
            age: c.age,
            birthDate: c.birthDate,
            description: `Edad registrada: ${c.age}, Edad calculada: ${calculateAgeFromDOB(c.birthDate)}`
        }))
    };
}

function checkAgeMissing(eventCompetitors) {
    const issues = eventCompetitors.filter(c => !c.age && c.age !== 0);
    return {
        name: 'Competidores sin edad registrada',
        count: issues.length,
        issues: issues.map(c => ({
            id: c.id,
            competitorNumber: c.competitorNumber,
            name: c.name,
            lastName: c.lastName,
            description: 'No tiene edad registrada'
        }))
    };
}

function checkSexCodes(eventCompetitors) {
    const validGenders = ['Masculino', 'Femenino', 'Mixto'];
    const issues = eventCompetitors.filter(c => !validGenders.includes(c.gender));
    return {
        name: 'Códigos de sexo inválidos',
        count: issues.length,
        issues: issues.map(c => ({
            id: c.id,
            competitorNumber: c.competitorNumber,
            name: c.name,
            lastName: c.lastName,
            gender: c.gender,
            description: `Género inválido: "${c.gender}"`
        }))
    };
}

function checkBibMissing(eventCompetitors) {
    const numbers = eventCompetitors
        .map(c => parseInt(c.competitorNumber))
        .filter(num => !isNaN(num))
        .sort((a, b) => a - b);
    
    let issues = [];
    if (numbers.length > 0) {
        const minNum = Math.min(...numbers);
        const maxNum = Math.max(...numbers);
        const allNumbers = Array.from({length: maxNum - minNum + 1}, (_, i) => minNum + i);
        const missingNumbers = allNumbers.filter(num => !numbers.includes(num));
        
        issues = missingNumbers.map(num => ({
            competitorNumber: num.toString(),
            description: `Número ${num} no asignado en la secuencia`
        }));
    }
    
    return {
        name: 'Números de dorsal faltantes en secuencia',
        count: issues.length,
        issues: issues
    };
}

function checkDuplicateNames(eventCompetitors) {
    const nameCounts = {};
    eventCompetitors.forEach(c => {
        const fullName = `${c.name} ${c.lastName}`.toLowerCase().trim();
        nameCounts[fullName] = (nameCounts[fullName] || 0) + 1;
    });
    
    const duplicateNames = Object.keys(nameCounts).filter(name => nameCounts[name] > 1);
    const issues = eventCompetitors.filter(c => {
        const fullName = `${c.name} ${c.lastName}`.toLowerCase().trim();
        return duplicateNames.includes(fullName);
    });
    
    return {
        name: 'Nombres duplicados',
        count: issues.length,
        issues: issues.map(c => ({
            id: c.id,
            competitorNumber: c.competitorNumber,
            name: c.name,
            lastName: c.lastName,
            description: `Nombre duplicado: ${c.name} ${c.lastName}`
        }))
    };
}

function checkTeamCounts(eventCompetitors) {
    const teamCounts = {};
    eventCompetitors.forEach(c => {
        if (c.team) {
            teamCounts[c.team] = (teamCounts[c.team] || 0) + 1;
        }
    });
    
    const sortedTeams = Object.entries(teamCounts)
        .sort((a, b) => b[1] - a[1])
        .map(([team, count]) => ({
            team: team,
            count: count,
            description: `${count} competidores`
        }));
    
    return {
        name: 'Conteo por equipo',
        count: Object.keys(teamCounts).length,
        issues: sortedTeams,
        isInfo: true
    };
}

function calculateAgeFromDOB(birthDate) {
    if (!birthDate) return null;
    const birth = new Date(birthDate);
    const today = new Date();
    let age = today.getFullYear() - birth.getFullYear();
    const monthDiff = today.getMonth() - birth.getMonth();
    if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < birth.getDate())) {
        age--;
    }
    return age;
}

// ============================================
// FUNCIONES DE PERSISTENCIA
// ============================================

function loadFromExcel(filePath) {
    try {
        if (fs.existsSync(filePath)) {
            const workbook = xlsx.readFile(filePath);
            const sheetName = workbook.SheetNames[0];
            const data = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName]);
            
            competitors = data.map((row, index) => ({
                id: index + 1,
                name: row.Nombre || '',
                lastName: row.Apellidos || '',
                birthDate: row['Fecha Nacimiento'] || null,
                age: row.Edad || 0,
                competitorNumber: row['Número Competidor'] || row.Número || `C${index + 1}`,
                eventId: row['ID Evento'] || 1,
                eventName: row.Evento || 'Evento Principal',
                distanceId: row['ID Distancia'] || 1,
                distanceName: row.Distancia || '5K',
                categoryId: row['ID Categoría'] || 1,
                categoryName: row.Categoría || '',
                gender: row.Sexo || '',
                team: row.Equipo || '',
                city: row.Ciudad || '',
                tags: row.Etiquetas ? 
                          String(row['Etiqueta']).split(',').map(tag => tag.trim()).filter(tag => tag) : [],
                chipId: row.ChipID || null,
                scanned: row.Escaneado === 'Sí' || false,
                createdAt: new Date().toISOString()
            }));
            
            console.log(`✅ Datos cargados desde Excel: ${competitors.length} competidores`);
            return true;
        }
    } catch (error) {
        console.error('❌ Error cargando datos desde Excel:', error);
    }
    return false;
}

function loadAllData() {
    try {
        if (fs.existsSync('eventos.json')) {
            const data = JSON.parse(fs.readFileSync('eventos.json', 'utf8'));
            events = data.events || [];
            distances = data.distances || [];
            categories = data.categories || [];
            activeEventId = data.activeEventId || null;
            console.log(`✅ Datos cargados: ${events.length} eventos, ${distances.length} distancias, ${categories.length} categorías`);
        } else {
            events = [
                { 
                    id: 1, 
                    name: 'Evento Principal', 
                    status: 'activo',
                    createdAt: new Date().toISOString() 
                }
            ];
            distances = [
                { 
                    id: 1, 
                    eventId: 1, 
                    name: '5K',
                    createdAt: new Date().toISOString()
                }
            ];
            categories = [
                { 
                    id: 1, 
                    distanceId: 1,
                    name: 'General', 
                    minAge: 0, 
                    maxAge: 100, 
                    gender: 'Mixto', 
                    ageReferenceDate: new Date().toISOString().split('T')[0]
                }
            ];
            activeEventId = 1;
            saveAllData();
        }
        
        loadFromExcel('competidores.xlsx');
        loadBackupData();
        
    } catch (error) {
        console.error('❌ Error cargando datos:', error);
    }
}

function saveAllData() {
    try {
        const data = {
            events,
            distances,
            categories,
            activeEventId
        };
        fs.writeFileSync('eventos.json', JSON.stringify(data, null, 2));
        console.log(`✅ Todos los datos guardados: ${events.length} eventos, ${distances.length} distancias, ${categories.length} categorías`);
        
        saveToExcel('competidores.xlsx');
        saveBackupData();
        
    } catch (error) {
        console.error('❌ Error guardando datos:', error);
    }
}

function saveBackupData() {
    try {
        const backupData = {
            competitors,
            events,
            distances,
            categories,
            activeEventId,
            massScannedChips
        };
        fs.writeFileSync('backup_data.json', JSON.stringify(backupData, null, 2));
    } catch (error) {
        console.error('❌ Error guardando datos de respaldo:', error);
    }
}

function getEventData(eventId) {
    const eventCompetitors = competitors.filter(c => c.eventId === eventId);
    const eventDistances = distances.filter(d => d.eventId === eventId);
    const eventCategories = categories.filter(cat => {
        const distance = distances.find(d => d.id === cat.distanceId);
        return distance && distance.eventId === eventId;
    });
    
    return {
        competitors: eventCompetitors,
        distances: eventDistances,
        categories: eventCategories,
        scanHistory: scanHistory.filter(scan => {
            const competitor = competitors.find(c => c.chipId === scan.chipId);
            return competitor && competitor.eventId === eventId;
        }),
        todayScans: eventCompetitors.filter(c => c.scanned).length,
        lastScanTime: lastScanTime,
        readerConnected,
        currentPort
    };
}

// ============================================
// FUNCIONES PARA SISTEMA DE ESTACIONES
// ============================================

function registerStation(stationId, socketId, stationName = null) {
    stations.set(stationId, {
        socketId: socketId,
        name: stationName || stationId,
        lastActivity: new Date().toISOString(),
        ip: socketId // En realidad debería obtener la IP del socket
    });
    
    // Inicializar array de lecturas si no existe
    if (!stationReadings.has(stationId)) {
        stationReadings.set(stationId, []);
    }
    
    console.log(`🏪 Estación registrada: ${stationId} (${stationName || 'Sin nombre'})`);
    return true;
}

function unregisterStation(stationId) {
    stations.delete(stationId);
    console.log(`🏪 Estación eliminada: ${stationId}`);
}

function getStationReadings(stationId, limit = 50) {
    if (!stationReadings.has(stationId)) {
        return [];
    }
    return stationReadings.get(stationId).slice(0, limit);
}

function clearStationReadings(stationId) {
    if (stationReadings.has(stationId)) {
        stationReadings.set(stationId, []);
        console.log(`🗑️ Lecturas limpiadas para estación: ${stationId}`);
        return true;
    }
    return false;
}

// ============================================
// CONFIGURACIÓN RFID (SERIAL)
// ============================================

async function listSerialPorts() {
    try {
        const ports = await SerialPort.list();
        console.log('\n=== PUERTOS SERIALES DISPONIBLES ===');
        ports.forEach((port, index) => {
            console.log(`${index + 1}. ${port.path} | Fabricante: ${port.manufacturer || 'Desconocido'} | ID: ${port.pnpId || 'N/A'}`);
        });
        console.log('====================================\n');
        return ports;
    } catch (error) {
        console.error('❌ Error listando puertos:', error);
        return [];
    }
}

async function initializeRFIDReader(portName) {
    try {
        if (serialPort && serialPort.isOpen) {
            console.log('🔒 Cerrando puerto anterior:', currentPort);
            await serialPort.close();
        }

        console.log(`🔌 Intentando conectar al lector RFID en: ${portName}`);

        serialPort = new SerialPort({ 
            path: portName,
            baudRate: 9600,
            dataBits: 8,
            parity: 'none',
            stopBits: 1,
            autoOpen: false
        });

        parser = serialPort.pipe(new ReadlineParser({ delimiter: '\r\n' }));

        serialPort.open((err) => {
            if (err) {
                console.error(`❌ Error abriendo puerto ${portName}:`, err.message);
                readerConnected = false;
                currentPort = null;
                
                io.emit('readerStatus', { 
                    connected: false, 
                    port: portName, 
                    error: err.message,
                    message: `Error conectando a ${portName}: ${err.message}`
                });
                return;
            }

            console.log(`✅ Lector RFID conectado correctamente en: ${portName}`);
            readerConnected = true;
            currentPort = portName;
            
            io.emit('readerStatus', { 
                connected: true, 
                port: portName, 
                error: null,
                message: `Conectado exitosamente a ${portName}`
            });

            setTimeout(() => {
                console.log('⚙️  Configurando lector RFID...');
                
                const initCommands = [
                    'M1\r\n',  // Modo continuo
                    'S2\r\n',  // Sin sonido
                    'R1\r\n'   // Repetir lectura
                ];
                
                initCommands.forEach((command, index) => {
                    setTimeout(() => {
                        serialPort.write(command, (err) => {
                            if (err) {
                                console.error('❌ Error enviando comando:', err);
                            } else {
                                console.log('📤 Comando enviado:', command.trim());
                            }
                        });
                    }, index * 500);
                });
            }, 1000);
        });

        parser.on('data', (data) => {
            const rawData = data.trim();
            
            if (rawData.includes('OK') || rawData.includes('ERROR') || rawData.length === 0) {
                console.log('📨 Respuesta del lector:', rawData);
                return;
            }
            
            console.log('📨 Datos crudos del lector:', rawData);
            
            // Intentar extraer Tag ID con formato IPICO primero
            let processedData = null;
            let chipId = extractTagIdFromIPICO(rawData);
            
            if (chipId) {
                processedData = {
                    chipId: chipId,
                    rawData: rawData,
                    type: 'IPICO'
                };
                console.log(`✅ Chip IPICO detectado: ${chipId}`);
            } else {
                // Procesar otros formatos
                processedData = processRFIDData(rawData);
            }
            
            if (processedData && processedData.chipId) {
                handleChipDetection(processedData.chipId, rawData);
            } else if (rawData.length > 0) {
                console.log('📝 Datos no procesados:', rawData);
                io.emit('readerData', {
                    rawData: rawData,
                    timestamp: new Date().toISOString(),
                    port: currentPort
                });
            }
        });

        serialPort.on('error', (err) => {
            console.error(`❌ Error en el lector RFID (${portName}):`, err.message);
            readerConnected = false;
            io.emit('readerStatus', { 
                connected: false, 
                port: currentPort, 
                error: err.message,
                message: `Error: ${err.message}`
            });
        });

        serialPort.on('close', () => {
            console.log(`⚠️  Puerto serial cerrado: ${currentPort}`);
            readerConnected = false;
            io.emit('readerStatus', { 
                connected: false, 
                port: currentPort, 
                error: 'Puerto cerrado',
                message: 'Puerto cerrado por el usuario'
            });
        });

    } catch (error) {
        console.error(`❌ Error inicializando lector RFID en ${portName}:`, error.message);
        readerConnected = false;
        io.emit('readerStatus', { 
            connected: false, 
            port: portName, 
            error: error.message,
            message: `Error de inicialización: ${error.message}`
        });
    }
}

function processRFIDData(rawData) {
    const cleanData = rawData.trim();
    
    console.log(`📝 Procesando datos RFID crudos: "${cleanData}"`);
    
    // ✅ EXTRAER SOLO BASE: 12 caracteres hex consecutivos (estándar IPICO)
    const baseMatch = cleanData.match(/([0-9A-Fa-f]{12})/);
    if (baseMatch) {
        const baseChipId = baseMatch[1].toUpperCase();
        console.log(`✅ BASE extraída (12 hex): ${baseChipId}`);
        
        return {
            chipId: baseChipId,  // ✅ SOLO LA BASE
            rawData: cleanData,
            type: 'IPICO',
            fullData: cleanData  // Guardar datos completos para referencia
        };
    }
    
    // ✅ EXTRAER SOLO BASE: 8 caracteres hex (formato alternativo)
    const base8Match = cleanData.match(/([0-9A-Fa-f]{8})/);
    if (base8Match) {
        const baseChipId = base8Match[1].toUpperCase();
        console.log(`✅ BASE extraída (8 hex): ${baseChipId}`);
        
        return {
            chipId: baseChipId,  // ✅ SOLO LA BASE
            rawData: cleanData,
            type: 'fixed',
            fullData: cleanData
        };
    }
    
    // ✅ EXTRAER SOLO BASE: 10 dígitos numéricos
    const baseDigitsMatch = cleanData.match(/^(\d{10})/);
    if (baseDigitsMatch) {
        const baseChipId = baseDigitsMatch[1];
        console.log(`✅ BASE extraída (10 dígitos): ${baseChipId}`);
        
        return {
            chipId: baseChipId,  // ✅ SOLO LA BASE
            rawData: cleanData,
            type: 'numeric',
            fullData: cleanData
        };
    }
    
    console.log(`⚠️  No se pudo extraer base del chip de: "${cleanData}"`);
    return null;
}

function handleChipDetection(chipId, rawData) {
    console.log(`✅ Chip RFID detectado: ${chipId}`);
    
    const competitor = competitors.find(c => c.chipId === chipId);
    
    // Use the station that requested the scan (set by socket handlers)
    const detectingStation = currentScanStationId || null;
    
    const chipData = {
        chipId: chipId,
        competitor,
        timestamp: new Date().toISOString(),
        rawData: rawData,
        port: currentPort,
        stationId: detectingStation
    };
    
    // Emitir a todos los clientes
    io.emit('chipScanned', chipData);
    
    // Manejar según el modo de escaneo actual
    switch (scanMode) {
        case 'assignment':
            handleAssignmentMode(chipId, detectingStation);
            break;
            
        case 'verification':
            handleVerificationMode(chipId, detectingStation);
            break;
            
        case 'registration':
            handleRegistrationMode(chipId, detectingStation);
            break;
            
        default:
            // Modo normal: solo notificar escaneo
            break;
    }
}

function handleAssignmentMode(chipId, stationId) {
    const assignmentResult = assignChipAutomatically(chipId, stationId);
    if (assignmentResult.success) {
        io.emit('autoAssignmentSuccess', {
            chipId: chipId,
            competitor: assignmentResult.competitor,
            timestamp: new Date().toISOString(),
            message: assignmentResult.message,
            code: assignmentResult.code
        });
        
        // Enviar a la estación específica si existe
        if (stationId && stations.has(stationId)) {
            const stationSocketId = stations.get(stationId).socketId;
            io.to(stationSocketId).emit('stationVerification', {
                ...assignmentResult,
                type: 'assignment',
                stationId: stationId
            });
        }
        
        // Actualizar datos del evento
        io.emit('eventData', getEventData(activeEventId));
        io.emit('verificationStats', getVerificationStats(activeEventId));
    } else {
        io.emit('autoAssignmentError', {
            chipId: chipId,
            message: assignmentResult.message,
            existingCompetitor: assignmentResult.competitor,
            code: assignmentResult.code
        });
    }
}

function handleVerificationMode(chipId, stationId) {
    const verificationResult = verifyChipData(chipId, stationId);
    
    // Emitir a todos los clientes
    io.emit('chipVerificationResult', verificationResult);
    
    // Enviar a la estación específica si existe
    if (stationId && stations.has(stationId)) {
        const stationSocketId = stations.get(stationId).socketId;
        io.to(stationSocketId).emit('stationVerification', {
            ...verificationResult,
            type: 'verification',
            stationId: stationId
        });
    }
    
    // Actualizar estadísticas de verificación
    io.emit('verificationStats', getVerificationStats(activeEventId));
    io.emit('eventData', getEventData(activeEventId));
    
    // Actualizar lista de competidores
    io.emit('eventData', getEventData(activeEventId));
}

function handleRegistrationMode(chipId, stationId) {
    io.emit('chipDetectedForRegistration', {
        chipId: chipId,
        timestamp: new Date().toISOString(),
        stationId: stationId
    });
}

// ============================================
// RUTAS API
// ============================================

// Ruta principal
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Ruta para subida masiva de competidores
app.post('/api/upload-bulk-excel', 
    upload.single('excelFile'), 
    handleUploadError,
    async (req, res) => {
        try {
            if (!req.file) {
                return res.status(400).json({ 
                    success: false, 
                    message: 'No se proporcionó ningún archivo' 
                });
            }

            if (!activeEventId) {
                // Intentar limpiar archivo subido
                try {
                    if (req.file && req.file.path) {
                        fs.unlinkSync(req.file.path);
                    }
                } catch (cleanupError) {
                    // Ignorar error de limpieza
                }
                
                return res.status(400).json({ 
                    success: false, 
                    message: 'No hay un evento activo seleccionado. Por favor, seleccione un evento primero.' 
                });
            }

            console.log(`📥 Archivo recibido: ${req.file.filename}`);
            console.log(`📊 Ruta: ${req.file.path}`);
            
            // Procesar el archivo
            const importedCount = await processBulkUpload(req.file.path);
            
            if (importedCount > 0) {
                // Notificar a todos los clientes
                io.emit('bulkImportResult', { 
                    success: true, 
                    count: importedCount,
                    message: `${importedCount} competidores importados correctamente`
                });
                
                // Actualizar datos del evento activo
                if (activeEventId) {
                    io.emit('eventData', getEventData(activeEventId));
                    io.emit('verificationStats', getVerificationStats(activeEventId));
                }
                
                res.json({ 
                    success: true, 
                    message: `${importedCount} competidores importados`,
                    count: importedCount,
                    filename: req.file.filename
                });
            } else {
                res.status(400).json({ 
                    success: false, 
                    message: 'No se pudieron importar competidores. Verifique el formato del archivo.' 
                });
            }
            
        } catch (error) {
            console.error('❌ Error procesando archivo:', error);
            res.status(500).json({ 
                success: false, 
                message: 'Error interno del servidor',
                error: process.env.NODE_ENV === 'development' ? error.message : undefined
            });
        }
    }
);

// Ruta para descargar plantilla Excel
app.get('/api/download-template', (req, res) => {
    try {
        // Crear plantilla básica
        const templateData = [
            {
                'Número': '1001',
                'Nombre': 'Juan',
                'Apellidos': 'Pérez López',
                'Fecha Nacimiento': '1990-05-15',
                'Edad': '33',
                'Distancia': '5K',
                'Categoría': 'General',
                'Sexo': 'Masculino',
                'Equipo': 'Corredores MX',
                'Ciudad': 'Ciudad de México',
                'Etiqueta': 'VIP,PATROCINADOR',
                'ChipID': 'A1B2C3D4'
            },
            {
                'Número': '1002',
                'Nombre': 'María',
                'Apellidos': 'García Sánchez',
                'Fecha Nacimiento': '1995-08-22',
                'Edad': '28',
                'Distancia': '10K',
                'Categoría': 'Femenil 25-35',
                'Sexo': 'Femenino',
                'Equipo': 'Atletas Pro',
                'Ciudad': 'Guadalajara',
                'Etiqueta': 'ELITE',
                'ChipID': 'E5F6G7H8'
            }
        ];

        const worksheet = xlsx.utils.json_to_sheet(templateData);
        const workbook = xlsx.utils.book_new();
        xlsx.utils.book_append_sheet(workbook, worksheet, 'Plantilla');
        
        const buffer = xlsx.write(workbook, { type: 'buffer', bookType: 'xlsx' });
        
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename=plantilla_competidores.xlsx');
        res.send(buffer);
        
        console.log('📄 Plantilla descargada');
        
    } catch (error) {
        console.error('❌ Error generando plantilla:', error);
        res.status(500).json({ success: false, message: 'Error generando plantilla' });
    }
});

// Ruta para verificar estado de uploads
app.get('/api/check-uploads', (req, res) => {
    try {
        const files = fs.readdirSync(UPLOADS_DIR);
        const serverInfo = {
            uploadsDir: UPLOADS_DIR,
            fileCount: files.length,
            files: files,
            activeEventId: activeEventId,
            competitorsCount: competitors.filter(c => c.eventId === activeEventId).length,
            multerConfigured: true,
            diskStorage: true
        };
        
        res.json(serverInfo);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Ruta para generar reporte PDF
app.post('/api/generate-pdf-report', (req, res) => {
    try {
        const { reportData, config, eventName } = req.body;
        
        if (!reportData || !Array.isArray(reportData)) {
            return res.status(400).json({ 
                success: false, 
                message: 'Datos del reporte inválidos' 
            });
        }
        
        const doc = new PDFDocument({ margin: 50 });
        const filename = `reporte_${eventName || 'competidores'}_${Date.now()}.pdf`;
        
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        
        doc.pipe(res);
        
        // Encabezado del reporte
        doc.fontSize(20).text('Reporte de Competidores', { align: 'center' });
        doc.moveDown();
        
        if (eventName) {
            doc.fontSize(12).text(`Evento: ${eventName}`, { align: 'center' });
        }
        
        doc.fontSize(10).text(`Fecha: ${new Date().toLocaleDateString()}`, { align: 'center' });
        doc.fontSize(10).text(`Total competidores: ${reportData.length}`, { align: 'center' });
        doc.moveDown();
        
        // Configuración del reporte
        if (config) {
            doc.fontSize(9).text('Configuración del reporte:', { underline: true });
            if (config.sortBy && config.sortBy.length > 0) {
                doc.fontSize(8).text(`Ordenado por: ${config.sortBy.join(', ')}`);
            }
            if (config.order) {
                doc.fontSize(8).text(`Orden: ${config.order === 'desc' ? 'Descendente' : 'Ascendente'}`);
            }
            if (config.filters) {
                const filters = [];
                if (config.filters.distance) filters.push(`Distancia: ${config.filters.distance}`);
                if (config.filters.category) filters.push(`Categoría: ${config.filters.category}`);
                if (config.filters.status) filters.push(`Estado: ${config.filters.status}`);
                if (filters.length > 0) {
                    doc.fontSize(8).text(`Filtros: ${filters.join('; ')}`);
                }
            }
            doc.moveDown();
        }
        
        // Crear tabla
        const tableTop = doc.y;
        const tableWidth = 500;
        const colWidth = tableWidth / 8;
        
        // Encabezados de la tabla
        const headers = ['Nº', 'Nombre', 'Apellidos', 'Edad', 'Distancia', 'Categoría', 'Equipo', 'Chip'];
        
        headers.forEach((header, i) => {
            doc.fontSize(9).font('Helvetica-Bold')
               .text(header, 50 + (i * colWidth), tableTop, { width: colWidth, align: 'center' });
        });
        
        doc.moveTo(50, tableTop + 15)
           .lineTo(50 + tableWidth, tableTop + 15)
           .stroke();
        
        // Datos de la tabla
        let y = tableTop + 25;
        reportData.forEach((competitor, index) => {
            if (y > 700) { // Nueva página si se llena
                doc.addPage();
                y = 50;
                
                // Repetir encabezados en nueva página
                headers.forEach((header, i) => {
                    doc.fontSize(9).font('Helvetica-Bold')
                       .text(header, 50 + (i * colWidth), y, { width: colWidth, align: 'center' });
                });
                
                doc.moveTo(50, y + 15)
                   .lineTo(50 + tableWidth, y + 15)
                   .stroke();
                
                y += 25;
            }
            
            const rowData = [
                competitor.competitorNumber || '',
                competitor.name || '',
                competitor.lastName || '',
                competitor.age || '',
                competitor.distanceName || '',
                competitor.categoryName || '',
                competitor.team || '',
                competitor.chipId ? 'Sí' : 'No'
            ];
            
            rowData.forEach((cell, i) => {
                doc.fontSize(8).font('Helvetica')
                   .text(cell, 50 + (i * colWidth), y, { width: colWidth, align: 'center' });
            });
            
            y += 20;
        });
        
        // Pie de página
        doc.fontSize(8).text(
            `Generado por Gran Retto Sistema de Cronometraje - Página ${doc.bufferedPageRange().count}`,
            50, doc.page.height - 50, { align: 'center' }
        );
        
        doc.end();
        
        console.log(`✅ Reporte PDF generado: ${filename}`);
        
    } catch (error) {
        console.error('❌ Error generando reporte PDF:', error);
        res.status(500).json({ 
            success: false, 
            message: 'Error generando reporte PDF' 
        });
    }
});

// Ruta para generar reporte Excel
app.post('/api/generate-excel-report', (req, res) => {
    try {
        const { reportData, config, eventName } = req.body;
        
        if (!reportData || !Array.isArray(reportData)) {
            return res.status(400).json({ 
                success: false, 
                message: 'Datos del reporte inválidos' 
            });
        }
        
        // Preparar datos para Excel
        const excelData = reportData.map(competitor => ({
            'Número': competitor.competitorNumber || '',
            'Nombre': competitor.name || '',
            'Apellidos': competitor.lastName || '',
            'Edad': competitor.age || '',
            'Distancia': competitor.distanceName || '',
            'Categoría': competitor.categoryName || '',
            'Equipo': competitor.team || '',
            'Chip ID': competitor.chipId || 'No asignado',
            'Estado Chip': competitor.chipId ? 'Asignado' : 'No asignado',
            'Verificado': competitor.scanned ? 'Sí' : 'No'
        }));
        
        // Crear workbook
        const workbook = xlsx.utils.book_new();
        const worksheet = xlsx.utils.json_to_sheet(excelData);
        
        // Agregar información del reporte
        const infoData = [
            ['Reporte de Competidores'],
            ['Evento:', eventName || ''],
            ['Fecha:', new Date().toLocaleDateString()],
            ['Hora:', new Date().toLocaleTimeString()],
            ['Total competidores:', reportData.length],
            [''],
            ['Configuración del reporte:'],
            ['Ordenamiento:', config?.sortBy?.join(', ') || 'Ninguno'],
            ['Orden:', config?.order === 'desc' ? 'Descendente' : 'Ascendente'],
            ['Filtros:', 
                config?.filters?.distance ? `Distancia: ${config.filters.distance}` : '',
                config?.filters?.category ? `Categoría: ${config.filters.category}` : '',
                config?.filters?.status ? `Estado: ${config.filters.status}` : ''
            ].filter(f => f).join('; ') || 'Ninguno'
        ];
        
        const infoSheet = xlsx.utils.aoa_to_sheet(infoData);
        
        xlsx.utils.book_append_sheet(workbook, worksheet, 'Competidores');
        xlsx.utils.book_append_sheet(workbook, infoSheet, 'Información');
        
        const buffer = xlsx.write(workbook, { type: 'buffer', bookType: 'xlsx' });
        const filename = `reporte_${eventName || 'competidores'}_${Date.now()}.xlsx`;
        
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send(buffer);
        
        console.log(`✅ Reporte Excel generado: ${filename}`);
        
    } catch (error) {
        console.error('❌ Error generando reporte Excel:', error);
        res.status(500).json({ 
            success: false, 
            message: 'Error generando reporte Excel' 
        });
    }
});

// Ruta para verificar integridad de datos
app.post('/api/check-data-integrity', (req, res) => {
    try {
        const { eventId, checks } = req.body;
        
        if (!eventId) {
            return res.status(400).json({ 
                success: false, 
                message: 'ID de evento requerido' 
            });
        }
        
        const eventCompetitors = competitors.filter(c => c.eventId === parseInt(eventId));
        const event = events.find(e => e.id === parseInt(eventId));
        
        if (!event) {
            return res.status(404).json({ 
                success: false, 
                message: 'Evento no encontrado' 
            });
        }
        
        const results = {
            eventId: parseInt(eventId),
            eventName: event.name,
            totalCompetitors: eventCompetitors.length,
            checks: {},
            generatedAt: new Date().toISOString()
        };
        
        // Ejecutar verificaciones solicitadas
        if (checks.includes('event-missing')) {
            results.checks['event-missing'] = checkEventMissing(eventCompetitors);
        }
        
        if (checks.includes('sex-missing')) {
            results.checks['sex-missing'] = checkSexMissing(eventCompetitors);
        }
        
        if (checks.includes('agegroup-missing')) {
            results.checks['agegroup-missing'] = checkAgeGroupMissing(eventCompetitors, eventId);
        }
        
        if (checks.includes('bib-duplicate')) {
            results.checks['bib-duplicate'] = checkBibDuplicate(eventCompetitors);
        }
        
        if (checks.includes('chip-missing')) {
            results.checks['chip-missing'] = checkChipMissing(eventCompetitors);
        }
        
        if (checks.includes('age-dob-inconsistent')) {
            results.checks['age-dob-inconsistent'] = checkAgeDOBInconsistent(eventCompetitors);
        }
        
        if (checks.includes('age-missing')) {
            results.checks['age-missing'] = checkAgeMissing(eventCompetitors);
        }
        
        if (checks.includes('sex-codes')) {
            results.checks['sex-codes'] = checkSexCodes(eventCompetitors);
        }
        
        if (checks.includes('bib-missing')) {
            results.checks['bib-missing'] = checkBibMissing(eventCompetitors);
        }
        
        if (checks.includes('duplicate-names')) {
            results.checks['duplicate-names'] = checkDuplicateNames(eventCompetitors);
        }
        
        if (checks.includes('team-counts')) {
            results.checks['team-counts'] = checkTeamCounts(eventCompetitors);
        }
        
        // Calcular resumen
        const criticalChecks = ['event-missing', 'sex-missing', 'agegroup-missing', 'bib-duplicate', 'chip-missing'];
        const nonCriticalChecks = ['age-dob-inconsistent', 'age-missing', 'sex-codes', 'bib-missing', 'duplicate-names', 'team-counts'];
        
        results.summary = {
            totalIssues: 0,
            criticalIssues: 0,
            nonCriticalIssues: 0,
            checkCount: Object.keys(results.checks).length
        };
        
        Object.keys(results.checks).forEach(checkId => {
            const check = results.checks[checkId];
            if (check.count > 0) {
                results.summary.totalIssues += check.count;
                if (criticalChecks.includes(checkId)) {
                    results.summary.criticalIssues += check.count;
                } else if (nonCriticalChecks.includes(checkId)) {
                    results.summary.nonCriticalIssues += check.count;
                }
            }
        });
        
        res.json({
            success: true,
            data: results,
            message: `Verificación completada: ${results.summary.totalIssues} problemas encontrados`
        });
        
    } catch (error) {
        console.error('❌ Error en verificación de integridad:', error);
        res.status(500).json({ 
            success: false, 
            message: 'Error en verificación de integridad' 
        });
    }
});

// Ruta para obtener lecturas de estación
app.get('/api/station-readings/:stationId', (req, res) => {
    try {
        const { stationId } = req.params;
        const { limit = 50 } = req.query;
        
        const readings = getStationReadings(stationId, parseInt(limit));
        
        res.json({
            success: true,
            stationId,
            readings,
            count: readings.length
        });
    } catch (error) {
        console.error('❌ Error obteniendo lecturas de estación:', error);
        res.status(500).json({ 
            success: false, 
            message: 'Error obteniendo lecturas' 
        });
    }
});

// Ruta para limpiar lecturas de estación
app.delete('/api/station-readings/:stationId', (req, res) => {
    try {
        const { stationId } = req.params;
        
        const cleared = clearStationReadings(stationId);
        
        if (cleared) {
            // Notificar a la estación específica
            const station = stations.get(stationId);
            if (station) {
                io.to(station.socketId).emit('stationReadingsCleared', { stationId });
            }
            
            res.json({
                success: true,
                message: `Lecturas de estación ${stationId} limpiadas`
            });
        } else {
            res.status(404).json({
                success: false,
                message: `Estación ${stationId} no encontrada`
            });
        }
    } catch (error) {
        console.error('❌ Error limpiando lecturas de estación:', error);
        res.status(500).json({ 
            success: false, 
            message: 'Error limpiando lecturas' 
        });
    }
});

// Ruta para obtener información de estaciones activas
app.get('/api/active-stations', (req, res) => {
    try {
        const activeStations = Array.from(stations.entries()).map(([stationId, data]) => ({
            stationId,
            name: data.name,
            lastActivity: data.lastActivity,
            readingsCount: stationReadings.has(stationId) ? stationReadings.get(stationId).length : 0
        }));
        
        res.json({
            success: true,
            stations: activeStations,
            count: activeStations.length
        });
    } catch (error) {
        console.error('❌ Error obteniendo estaciones activas:', error);
        res.status(500).json({ 
            success: false, 
            message: 'Error obteniendo estaciones' 
        });
    }
});

// ============================================
// SOCKET.IO EVENT HANDLERS COMPLETOS
// ============================================

io.on('connection', (socket) => {
    console.log('🔌 Cliente conectado:', socket.id);
    
    // Enviar datos iniciales
    socket.emit('initialData', {
        events,
        activeEventId,
        readerConnected,
        currentPort,
        availablePorts,
        massScannedChips
    });
    
    if (activeEventId) {
        socket.emit('eventData', getEventData(activeEventId));
        socket.emit('verificationStats', getVerificationStats(activeEventId));
    }
    
    // ============================================
    // EVENTOS DEL SISTEMA DE ESTACIONES
    // ============================================
    
    socket.on('registerStation', (data) => {
        try {
            const { stationId, stationName } = data;
            
            if (!stationId || stationId.trim() === '') {
                socket.emit('stationRegistrationResult', {
                    success: false,
                    message: 'ID de estación requerido'
                });
                return;
            }
            
            const registered = registerStation(stationId, socket.id, stationName);
            
            if (registered) {
                // Enviar lecturas existentes de esta estación
                const readings = getStationReadings(stationId);
                
                socket.emit('stationRegistrationResult', {
                    success: true,
                    stationId,
                    stationName: stationName || stationId,
                    existingReadings: readings,
                    message: `Estación ${stationId} registrada correctamente`
                });
                
                console.log(`🏪 Estación ${stationId} registrada para socket ${socket.id}`);
            } else {
                socket.emit('stationRegistrationResult', {
                    success: false,
                    message: 'Error registrando estación'
                });
            }
        } catch (error) {
            console.error('❌ Error registrando estación:', error);
            socket.emit('stationRegistrationResult', {
                success: false,
                message: 'Error interno del servidor'
            });
        }
    });
    
    socket.on('getStationReadings', (stationId) => {
        try {
            const readings = getStationReadings(stationId);
            socket.emit('stationReadingsData', {
                stationId,
                readings,
                count: readings.length
            });
        } catch (error) {
            console.error('❌ Error obteniendo lecturas de estación:', error);
            socket.emit('stationReadingsError', {
                stationId,
                message: 'Error obteniendo lecturas'
            });
        }
    });
    
    socket.on('clearStationReadings', (stationId) => {
        try {
            const cleared = clearStationReadings(stationId);
            socket.emit('stationReadingsCleared', {
                stationId,
                success: cleared,
                message: cleared ? 'Lecturas limpiadas' : 'Estación no encontrada'
            });
        } catch (error) {
            console.error('❌ Error limpiando lecturas de estación:', error);
            socket.emit('stationReadingsError', {
                stationId,
                message: 'Error limpiando lecturas'
            });
        }
    });
    
    // ============================================
    // EVENTOS DE RFID Y ESCANEO
    // ============================================
    
    socket.on('setScanMode', (mode) => {
        scanMode = mode;
        console.log(`🔧 Modo de escaneo cambiado a: ${mode}`);
        socket.emit('scanModeChanged', { mode });
        // limpiar asociación de estación cuando se vuelve a modo normal
        if (mode === 'normal') {
            currentScanStationId = null;
        }
        
        // Notificar al cliente sobre el cambio de modo
        switch (mode) {
            case 'assignment':
                socket.emit('assignmentScanReady', { 
                    ready: true, 
                    message: 'Modo asignación activado. Escanee chips para asignarlos automáticamente al siguiente competidor sin chip.' 
                });
                break;
            case 'verification':
                socket.emit('verificationScanReady', { 
                    ready: true, 
                    message: 'Modo verificación activado. Escanee chips para ver los datos del competidor.' 
                });
                break;
            case 'registration':
                socket.emit('registrationScanReady', { 
                    ready: true, 
                    message: 'Modo registro activado. Escanee el chip para asignarlo al nuevo competidor.' 
                });
                break;
        }
    });
    
    socket.on('scanForRegistration', (data = {}) => {
        scanMode = 'registration';
        currentScanStationId = (data && data.stationId) ? data.stationId : null;
        console.log('📋 Modo registro activado - Listo para escanear chip (station:', currentScanStationId, ')');
        socket.emit('registrationScanReady', { 
            ready: true, 
            stationId: currentScanStationId,
            message: 'Modo registro activado. Escanee el chip para asignarlo al nuevo competidor.' 
        });
    });
    
    socket.on('scanForAssignment', (data = {}) => {
        scanMode = 'assignment';
        currentScanStationId = (data && data.stationId) ? data.stationId : null;
        const stationId = currentScanStationId;
        console.log(`📋 Modo asignación activado para estación: ${stationId || 'desconocida'}`);
        socket.emit('assignmentScanReady', { 
            ready: true, 
            stationId,
            message: 'Modo asignación activado. Escanee chips para asignarlos automáticamente al siguiente competidor sin chip.' 
        });
    });
    
    socket.on('scanForVerification', (data = {}) => {
        scanMode = 'verification';
        currentScanStationId = (data && data.stationId) ? data.stationId : null;
        const stationId = currentScanStationId;
        console.log(`🔍 Modo verificación activado para estación: ${stationId || 'desconocida'}`);
        socket.emit('verificationScanReady', { 
            ready: true, 
            stationId,
            message: 'Modo verificación activado. Escanee un chip para ver los datos del competidor.' 
        });
    });
    
    socket.on('chipScannedForAssignment', (data) => {
        try {
            let { chipId, stationId, timestamp } = data;
            
            // ✅ LIMPIAR chipId - solo caracteres base, SIN timestamp
            chipId = chipId.trim().toUpperCase();
            
            console.log(`🎯 Chip escaneado para asignación: ${chipId} (estación: ${stationId})`);
            
            const result = assignChipAutomatically(chipId, stationId);
            
            if (result.success) {
                // ✅ Notificar éxito con chipId LIMPIO
                socket.emit('autoAssignmentSuccess', {
                    chipId: chipId,  // ✅ Usar chipId limpio
                    competitor: result.competitor,
                    timestamp: new Date().toISOString(),
                    message: result.message,
                    code: result.code
                });
                
                // Notificar a la estación específica si existe
                if (stationId && stations.has(stationId)) {
                    const stationSocketId = stations.get(stationId).socketId;
                    io.to(stationSocketId).emit('stationVerification', {
                        type: 'assignment',
                        chipId: chipId,
                        competitor: result.competitor,
                        stationId,
                        timestamp: new Date().toISOString()
                    });
                }
                
                // Actualizar todos los clientes
                io.emit('eventData', getEventData(activeEventId));
                io.emit('verificationStats', getVerificationStats(activeEventId));
                
                // ✅ Emitir notificación VISUAL/AUDIO
                io.emit('assignmentNotification', {
                    chipId: chipId,
                    competitorNumber: result.competitor.competitorNumber,
                    competitorName: `${result.competitor.name} ${result.competitor.lastName}`,
                    stationId: stationId,
                    timestamp: new Date().toISOString()
                });
                
            } else {
                socket.emit('autoAssignmentError', {
                    chipId: chipId,
                    message: result.message,
                    existingCompetitor: result.competitor,
                    code: result.code
                });
                
                // Emitir notificación de error
                io.emit('assignmentError', {
                    chipId: chipId,
                    message: result.message,
                    stationId: stationId
                });
            }
        } catch (error) {
            console.error('❌ Error en asignación automática:', error);
            socket.emit('autoAssignmentError', {
                chipId: data.chipId,
                message: 'Error interno del servidor',
                code: 'ERROR'
            });
        }
    });
    
    socket.on('chipScannedForVerification', (data) => {
        try {
            const { chipId, stationId, timestamp } = data;
            console.log(`🔍 Chip escaneado para verificación: ${chipId} (estación: ${stationId})`);
            
            const result = verifyChipData(chipId, stationId);
            
            // Emitir resultado a todos los clientes
            socket.emit('chipVerificationResult', result);
            
            // Notificar a la estación específica si existe
            if (stationId && stations.has(stationId)) {
                const stationSocketId = stations.get(stationId).socketId;
                io.to(stationSocketId).emit('stationVerification', {
                    ...result,
                    type: 'verification',
                    stationId
                });
            }
            
            // Actualizar estadísticas
            io.emit('verificationStats', getVerificationStats(activeEventId));
            io.emit('eventData', getEventData(activeEventId));
            
        } catch (error) {
            console.error('❌ Error en verificación de chip:', error);
            socket.emit('chipVerificationError', {
                chipId: data.chipId,
                message: 'Error interno del servidor'
            });
        }
    });
    
    socket.on('chipScanned', (data) => {
        try {
            const { chipId, stationId } = data;
            console.log(`📡 Chip escaneado (general): ${chipId}`);
            
            // Registrar el escaneo en la estación
            if (stationId && stationReadings.has(stationId)) {
                const readings = stationReadings.get(stationId);
                readings.unshift({
                    chipId,
                    timestamp: new Date().toISOString(),
                    stationId
                });
                if (readings.length > 100) readings.pop();
            }
            
            saveAllData();
            
            // Notificar a todos los clientes
            io.emit('chipScannedBroadcast', {
                chipId,
                timestamp: new Date().toISOString(),
                stationId
            });
            
        } catch (error) {
            console.error('❌ Error procesando escaneo de chip:', error);
        }
    });
    
    socket.on('getVerificationStats', () => {
        try {
            const stats = getVerificationStats(activeEventId);
            socket.emit('verificationStats', stats);
        } catch (error) {
            console.error('❌ Error obteniendo estadísticas:', error);
            socket.emit('verificationStats', {
                total: 0,
                verified: 0,
                notVerified: 0,
                withChip: 0,
                withoutChip: 0,
                verificationRate: '0%'
            });
        }
    });
    
    socket.on('getNextUnassigned', () => {
        try {
            if (!activeEventId) {
                socket.emit('nextUnassignedResult', {
                    success: false,
                    message: 'No hay evento activo seleccionado',
                    code: 'NO_EVENT'
                });
                return;
            }
            
            const nextCompetitor = findNextCompetitorWithoutChip(activeEventId);
            
            if (!nextCompetitor) {
                socket.emit('nextUnassignedResult', {
                    success: false,
                    message: 'No hay competidores sin chip en el evento activo',
                    code: 'NO_UNASSIGNED'
                });
                return;
            }
            
            socket.emit('nextUnassignedResult', {
                success: true,
                competitor: nextCompetitor,
                message: `Siguiente competidor sin chip: ${nextCompetitor.competitorNumber}`
            });
        } catch (error) {
            console.error('❌ Error obteniendo siguiente sin asignar:', error);
            socket.emit('nextUnassignedResult', {
                success: false,
                message: 'Error interno del servidor',
                code: 'ERROR'
            });
        }
    });
    
    socket.on('verifyChip', (chipId) => {
        try {
            if (!chipId || chipId.trim() === '') {
                socket.emit('chipVerificationResult', {
                    found: false,
                    message: 'ID de chip inválido'
                });
                return;
            }
            
            const result = verifyChipData(chipId.trim(), null);
            socket.emit('chipVerificationResult', result);
            
            // Actualizar estadísticas
            if (activeEventId) {
                io.emit('verificationStats', getVerificationStats(activeEventId));
                io.emit('eventData', getEventData(activeEventId));
            }
        } catch (error) {
            console.error('❌ Error verificando chip:', error);
            socket.emit('chipVerificationResult', {
                found: false,
                message: 'Error interno del servidor'
            });
        }
    });
    
    socket.on('getReportData', (data) => {
        try {
            const { eventId, filters = {}, sortBy = [], order = 'asc' } = data;
            
            let reportData = competitors.filter(c => c.eventId === parseInt(eventId));
            
            // Aplicar filtros
            if (filters.distance) {
                reportData = reportData.filter(c => c.distanceId == filters.distance);
            }
            
            if (filters.category) {
                reportData = reportData.filter(c => c.categoryName === filters.category);
            }
            
            if (filters.status) {
                switch (filters.status) {
                    case 'verified':
                        reportData = reportData.filter(c => c.scanned);
                        break;
                    case 'not-verified':
                        reportData = reportData.filter(c => !c.scanned);
                        break;
                    case 'with-chip':
                        reportData = reportData.filter(c => c.chipId && c.chipId.trim() !== '');
                        break;
                    case 'without-chip':
                        reportData = reportData.filter(c => !c.chipId || c.chipId.trim() === '');
                        break;
                }
            }
            
            // Ordenar datos
            if (sortBy.length > 0) {
                reportData.sort((a, b) => {
                    for (const sortField of sortBy) {
                        let comparison = 0;
                        
                        switch (sortField) {
                            case 'age':
                                comparison = (a.age || 0) - (b.age || 0);
                                break;
                            case 'team':
                                comparison = (a.team || '').localeCompare(b.team || '');
                                break;
                            case 'alphabetical':
                                comparison = (a.name || '').localeCompare(b.name || '');
                                if (comparison === 0) {
                                    comparison = (a.lastName || '').localeCompare(b.lastName || '');
                                }
                                break;
                            case 'number':
                                const numA = parseInt(a.competitorNumber) || 0;
                                const numB = parseInt(b.competitorNumber) || 0;
                                comparison = numA - numB;
                                break;
                            case 'category':
                                comparison = (a.categoryName || '').localeCompare(b.categoryName || '');
                                break;
                            case 'distance':
                                comparison = (a.distanceName || '').localeCompare(b.distanceName || '');
                                break;
                        }
                        
                        if (comparison !== 0) {
                            return order === 'desc' ? comparison * -1 : comparison;
                        }
                    }
                    return 0;
                });
            }
            
            socket.emit('reportData', {
                success: true,
                data: reportData,
                total: reportData.length,
                event: events.find(e => e.id === parseInt(eventId))
            });
            
        } catch (error) {
            console.error('❌ Error obteniendo datos para reporte:', error);
            socket.emit('reportData', {
                success: false,
                message: 'Error obteniendo datos para reporte'
            });
        }
    });
    
    socket.on('exportIntegrityData', (data) => {
        try {
            const { eventId, checkResults } = data;
            const event = events.find(e => e.id === parseInt(eventId));
            
            if (!event) {
                socket.emit('integrityExportResult', {
                    success: false,
                    message: 'Evento no encontrado'
                });
                return;
            }
            
            // Preparar datos para exportación
            const exportData = [];
            
            Object.keys(checkResults).forEach(checkId => {
                const check = checkResults[checkId];
                if (check.issues && check.issues.length > 0) {
                    check.issues.forEach(issue => {
                        exportData.push({
                            'Tipo de Problema': check.name,
                            'Número Competidor': issue.competitorNumber || 'N/A',
                            'Nombre': issue.name || '',
                            'Apellidos': issue.lastName || '',
                            'Edad': issue.age || '',
                            'Equipo': issue.team || '',
                            'Distancia': issue.distanceName || '',
                            'Categoría': issue.categoryName || '',
                            'Descripción': issue.description || ''
                        });
                    });
                }
            });
            
            if (exportData.length === 0) {
                socket.emit('integrityExportResult', {
                    success: false,
                    message: 'No hay datos para exportar'
                });
                return;
            }
            
            // Crear Excel
            const worksheet = xlsx.utils.json_to_sheet(exportData);
            const workbook = xlsx.utils.book_new();
            xlsx.utils.book_append_sheet(workbook, worksheet, 'Problemas de Integridad');
            
            const buffer = xlsx.write(workbook, { type: 'buffer', bookType: 'xlsx' });
            const filename = `verificaciones_integridad_${event.name}_${Date.now()}.xlsx`;
            const filePath = path.join(UPLOADS_DIR, filename);
            
            fs.writeFileSync(filePath, buffer);
            
            socket.emit('integrityExportResult', {
                success: true,
                filename: filename,
                filePath: filePath,
                message: `${exportData.length} problemas exportados`
            });
            
        } catch (error) {
            console.error('❌ Error exportando datos de integridad:', error);
            socket.emit('integrityExportResult', {
                success: false,
                message: 'Error exportando datos'
            });
        }
    });
    
    // ============================================
    // EVENTOS DE GESTIÓN DE DATOS
    // ============================================
    
    socket.on('getMassScannedChips', () => {
        socket.emit('massScannedChips', massScannedChips);
    });
    
    socket.on('addMassScannedChip', (chipId) => {
        const added = addMassScannedChip(chipId);
        socket.emit('massChipAdded', { chipId, added });
        io.emit('massScannedChipsUpdated', massScannedChips);
    });
    
    socket.on('assignMassChips', () => {
        const assignedCount = assignMassChips();
        socket.emit('massChipsAssigned', { assignedCount });
        
        if (activeEventId) {
            io.emit('eventData', getEventData(activeEventId));
            io.emit('verificationStats', getVerificationStats(activeEventId));
        }
    });
    
    socket.on('findCompetitorByNumber', (competitorNumber) => {
        const competitor = findCompetitorByNumber(competitorNumber);
        socket.emit('competitorFound', { competitorNumber, competitor });
    });
    
    socket.on('importBulkCompetitors', (fileName) => {
        const filePath = path.join(UPLOADS_DIR, fileName);
        if (fs.existsSync(filePath)) {
            const importedCount = importBulkData(filePath);
            socket.emit('bulkImportResult', { 
                success: importedCount > 0, 
                count: importedCount,
                message: importedCount > 0 ? 
                    `${importedCount} competidores importados` : 
                    'Error en la importación'
            });
            
            if (activeEventId && importedCount > 0) {
                io.emit('eventData', getEventData(activeEventId));
                io.emit('verificationStats', getVerificationStats(activeEventId));
            }
        } else {
            socket.emit('bulkImportResult', { 
                success: false, 
                message: 'Archivo no encontrado en el servidor' 
            });
        }
    });
    
    socket.on('getPorts', async () => {
        console.log('📋 Solicitando lista de puertos...');
        availablePorts = await listSerialPorts();
        socket.emit('portsList', availablePorts);
    });
    
    socket.on('connectToPort', (portName) => {
        console.log(`🔌 Solicitando conexión a puerto: ${portName}`);
        initializeRFIDReader(portName);
    });
    
    socket.on('disconnectReader', () => {
        if (serialPort && serialPort.isOpen) {
            console.log('🔒 Desconectando lector RFID...');
            serialPort.close();
        }
    });
    
    socket.on('updateEventName', (data) => {
        const { eventId, newName } = data;
        const event = events.find(e => e.id === eventId);
        if (event) {
            event.name = newName;
            
            competitors.forEach(comp => {
                if (comp.eventId === eventId) {
                    comp.eventName = newName;
                }
            });
            
            distances.forEach(dist => {
                if (dist.eventId === eventId) {
                    dist.eventName = newName;
                }
            });
            
            saveAllData();
            io.emit('eventNameUpdated', { eventId, newName });
            console.log(`✅ Nombre del evento actualizado: ${newName}`);
        }
    });
    
    socket.on('deleteEvent', (eventId) => {
        competitors = competitors.filter(c => c.eventId !== eventId);
        distances = distances.filter(d => d.eventId !== eventId);
        const eventDistanceIds = distances.filter(d => d.eventId === eventId).map(d => d.id);
        categories = categories.filter(cat => !eventDistanceIds.includes(cat.distanceId));
        events = events.filter(e => e.id !== eventId);
        
        if (activeEventId === eventId) {
            activeEventId = events.length > 0 ? events[0].id : null;
        }
        
        saveAllData();
        
        io.emit('eventDeleted', eventId);
        io.emit('activeEventChanged', activeEventId);
        
        if (activeEventId) {
            io.emit('eventData', getEventData(activeEventId));
            io.emit('verificationStats', getVerificationStats(activeEventId));
        } else {
            io.emit('eventData', {
                competitors: [],
                distances: [],
                categories: [],
                scanHistory: [],
                todayScans: 0,
                lastScanTime: null,
                readerConnected,
                currentPort
            });
        }
        
        console.log(`✅ Evento eliminado: ${eventId}`);
    });
    
    socket.on('setActiveEvent', (eventId) => {
        activeEventId = eventId;
        saveAllData();
        io.emit('activeEventChanged', activeEventId);
        
        if (activeEventId) {
            io.emit('eventData', getEventData(activeEventId));
            io.emit('verificationStats', getVerificationStats(activeEventId));
        } else {
            io.emit('eventData', {
                competitors: [],
                distances: [],
                categories: [],
                scanHistory: [],
                todayScans: 0,
                lastScanTime: null,
                readerConnected,
                currentPort
            });
        }
        
        console.log(`✅ Evento activo cambiado a: ${eventId}`);
    });
    
    socket.on('getActiveEvent', () => {
        socket.emit('activeEventChanged', activeEventId);
    });
    
    socket.on('getEventData', (eventId) => {
        if (eventId) {
            socket.emit('eventData', getEventData(eventId));
        }
    });
    
    socket.on('addCompetitor', (competitor) => {
        if (!activeEventId) {
            socket.emit('error', { message: 'No hay un evento activo seleccionado' });
            return;
        }
        
        competitor.id = competitors.length > 0 ? Math.max(...competitors.map(c => c.id)) + 1 : 1;
        competitor.eventId = activeEventId;
        
        const event = events.find(e => e.id === activeEventId);
        const distance = distances.find(d => d.id === competitor.distanceId);
        const category = categories.find(c => c.id === competitor.categoryId);
        
        if (event) competitor.eventName = event.name;
        if (distance) competitor.distanceName = distance.name;
        if (category) competitor.categoryName = category.name;
        
        competitors.push(competitor);
        io.emit('competitorUpdated', competitor);
        console.log('✅ Competidor agregado:', competitor.name);
        
        saveAllData();
        
        if (activeEventId) {
            io.emit('eventData', getEventData(activeEventId));
            io.emit('verificationStats', getVerificationStats(activeEventId));
        }
    });
    
    socket.on('updateCompetitor', (competitor) => {
        const index = competitors.findIndex(c => c.id === competitor.id);
        if (index !== -1) {
            competitors[index] = competitor;
            io.emit('competitorUpdated', competitor);
            console.log('✅ Competidor actualizado:', competitor.name);
            
            saveAllData();
            
            if (activeEventId && competitor.eventId === activeEventId) {
                io.emit('eventData', getEventData(activeEventId));
                io.emit('verificationStats', getVerificationStats(activeEventId));
            }
        }
    });
    
    socket.on('deleteCompetitor', (competitorId) => {
        const competitor = competitors.find(c => c.id === competitorId);
        competitors = competitors.filter(c => c.id !== competitorId);
        io.emit('competitorDeleted', competitorId);
        console.log('✅ Competidor eliminado:', competitorId);
        
        saveAllData();
        
        if (activeEventId && competitor && competitor.eventId === activeEventId) {
            io.emit('eventData', getEventData(activeEventId));
            io.emit('verificationStats', getVerificationStats(activeEventId));
        }
    });
    
    socket.on('createEvent', (eventData) => {
        const newEvent = {
            id: events.length > 0 ? Math.max(...events.map(e => e.id)) + 1 : 1,
            name: eventData.name,
            status: eventData.status || 'activo',
            createdAt: new Date().toISOString()
        };
        
        events.push(newEvent);
        
        if (events.length === 1) {
            activeEventId = newEvent.id;
        }
        
        io.emit('eventCreated', newEvent);
        io.emit('activeEventChanged', activeEventId);
        
        if (activeEventId === newEvent.id) {
            io.emit('eventData', getEventData(activeEventId));
        }
        
        saveAllData();
        console.log('✅ Evento creado:', newEvent.name);
    });
    
    socket.on('createDistance', (distanceData) => {
        if (!activeEventId) {
            socket.emit('error', { message: 'No hay un evento activo seleccionado' });
            return;
        }
        
        const event = events.find(e => e.id === activeEventId);
        if (!event) {
            socket.emit('error', { message: 'Evento no encontrado' });
            return;
        }
        
        const newDistance = {
            id: distances.length > 0 ? Math.max(...distances.map(d => d.id)) + 1 : 1,
            eventId: activeEventId,
            eventName: event.name,
            name: distanceData.name,
            createdAt: new Date().toISOString()
        };
        
        distances.push(newDistance);
        io.emit('distanceCreated', newDistance);
        saveAllData();
        console.log('✅ Distancia creada:', newDistance.name);
    });
    
    socket.on('deleteDistance', (distanceId) => {
        categories = categories.filter(cat => cat.distanceId !== distanceId);
        distances = distances.filter(d => d.id !== distanceId);
        io.emit('distancesUpdated', distances.filter(d => d.eventId === activeEventId));
        saveAllData();
        console.log('✅ Distancia eliminada:', distanceId);
    });
    
    socket.on('createCategory', (categoryData) => {
        if (!activeEventId) {
            socket.emit('error', { message: 'No hay un evento activo seleccionado' });
            return;
        }
        
        const distance = distances.find(d => d.id === categoryData.distanceId);
        if (!distance) {
            socket.emit('error', { message: 'Distancia no encontrada' });
            return;
        }
        
        const newCategory = {
            id: categories.length > 0 ? Math.max(...categories.map(c => c.id)) + 1 : 1,
            distanceId: categoryData.distanceId,
            name: categoryData.name,
            minAge: categoryData.minAge,
            maxAge: categoryData.maxAge,
            gender: categoryData.gender,
            ageReferenceDate: categoryData.ageReferenceDate
        };
        
        categories.push(newCategory);
        io.emit('categoryCreated', newCategory);
        saveAllData();
        console.log('✅ Categoría creada:', newCategory.name);
    });
    
    socket.on('deleteCategory', (categoryId) => {
        categories = categories.filter(c => c.id !== categoryId);
        io.emit('categoriesUpdated', categories.filter(cat => {
            const distance = distances.find(d => d.id === cat.distanceId);
            return distance && distance.eventId === activeEventId;
        }));
        saveAllData();
        console.log('✅ Categoría eliminada:', categoryId);
    });
    
    socket.on('resetScans', () => {
        competitors.forEach(competitor => {
            if (competitor.eventId === activeEventId) {
                competitor.scanned = false;
                competitor.lastScanned = null;
            }
        });
        
        // También limpiar historial de escaneos para este evento
        scanHistory = scanHistory.filter(scan => {
            const competitor = competitors.find(c => c.chipId === scan.chipId);
            return !competitor || competitor.eventId !== activeEventId;
        });
        
        saveAllData();
        
        if (activeEventId) {
            io.emit('eventData', getEventData(activeEventId));
            io.emit('verificationStats', getVerificationStats(activeEventId));
        }
        
        console.log('🔄 Escaneos reiniciados para el evento activo');
    });
    
    socket.on('uploadExcel', (fileData) => {
        const success = loadFromExcel('competidores.xlsx');
        if (success) {
            if (activeEventId) {
                io.emit('eventData', getEventData(activeEventId));
                io.emit('verificationStats', getVerificationStats(activeEventId));
            }
            socket.emit('uploadResult', { success: true, message: 'Datos cargados correctamente' });
        } else {
            socket.emit('uploadResult', { success: false, message: 'Error cargando datos' });
        }
    });
    
    socket.on('downloadExcel', () => {
        const success = saveToExcel('competidores_export.xlsx');
        socket.emit('downloadResult', { 
            success, 
            message: success ? 'Archivo listo para descargar' : 'Error generando archivo',
            filename: 'competidores_export.xlsx'
        });
    });
});


// ============================================
// INICIALIZACIÓN DEL SERVIDOR
// ============================================

loadAllData();

const PORT = process.env.PORT || 8080;

server.listen(PORT, '0.0.0.0', () => {
    const os = require('os');
    const networkInterfaces = os.networkInterfaces();
    
    console.log(`\n🚀 ========================================`);
    console.log(`🚀 Servidor Gran Retto ejecutándose`);
    console.log(`🚀 ========================================`);
    console.log(`📱 Acceso local: http://localhost:${PORT}`);
    
    // Mostrar todas las IPs disponibles
    Object.keys(networkInterfaces).forEach((interfaceName) => {
        networkInterfaces[interfaceName].forEach((interface) => {
            // Solo mostrar IPv4 que no sean loopback (127.0.0.1)
            if (interface.family === 'IPv4' && !interface.internal) {
                console.log(`🌐 Acceso en red: http://${interface.address}:${PORT}`);
            }
        });
    });
    
    console.log(`📊 Competidores cargados: ${competitors.length}`);
    console.log(`📅 Eventos cargados: ${events.length}`);
    console.log(`🏃 Distancias cargadas: ${distances.length}`);
    console.log(`📋 Categorías cargadas: ${categories.length}`);
    console.log(`🎯 Evento activo: ${activeEventId || 'Ninguno'}`);
    console.log(`🔌 Lector RFID: ${readerConnected ? `Conectado a ${currentPort}` : 'Desconectado'}`);
    console.log(`📁 Uploads dir: ${UPLOADS_DIR}`);
    console.log(`🏪 Sistema de estaciones: ${stations.size} estaciones registradas`);
    console.log(`🆕 FUNCIONES COMPLETAS ACTIVADAS:`);
    console.log(`   • Sistema de múltiples estaciones ✓`);
    console.log(`   • Lecturas separadas por estación ✓`);
    console.log(`   • Sistema de reportes completo ✓`);
    console.log(`   • Verificaciones de integridad (12 checks) ✓`);
    console.log(`   • Exportación a PDF, Excel, CSV ✓`);
    console.log(`   • Generación de reportes con filtros ✓`);
    console.log(`   • Asignación automática consecutiva ✓`);
    console.log(`   • Verificación completa de chips ✓`);
    console.log(`🔧 Modos de escaneo disponibles:`);
    console.log(`   • Normal: ${scanMode === 'normal' ? '✓' : '✗'}`);
    console.log(`   • Asignación automática: ${scanMode === 'assignment' ? '✓' : '✗'}`);
    console.log(`   • Verificación: ${scanMode === 'verification' ? '✓' : '✗'}`);
    console.log(`   • Registro: ${scanMode === 'registration' ? '✓' : '✗'}`);
    console.log(`========================================\n`);
    
    console.log(`⚠️  IMPORTANTE: Para acceder desde otros dispositivos:`);
    console.log(`1. Usa una de las IPs mostradas arriba`);
    console.log(`2. Asegúrate que estén en la misma red WiFi/Ethernet`);
    console.log(`3. Cada laptop puede configurar su propia estación`);
    console.log(`4. Las lecturas se separan automáticamente por estación`);
});