@echo off
chcp 65001 >nul
echo Dijital Cuzdan baslatiliyor (ilk seferde 3-5 dakika surebilir)...
docker info >nul 2>&1
if errorlevel 1 (
  echo.
  echo Docker calismiyor. Once Docker Desktop'i acin, sonra bu dosyayi tekrar calistirin.
  pause
  exit /b 1
)
docker compose up -d --build --wait
if errorlevel 1 (
  echo.
  echo Baslatma basarisiz. Ayrinti icin: docker compose logs
  pause
  exit /b 1
)
echo.
echo Hazir:  http://localhost:3000   (giris ekranindaki hizli giris dugmelerini kullanin)
echo Durdurmak icin: durdur.bat
start "" http://localhost:3000
pause
