/**
 * Demo (seed) verisi. Her servis yalnızca KENDİ veritabanına düşen kısmı yazar:
 * auth-service kullanıcıları/parolaları, wallet-service cüzdanları/bakiyeleri.
 * Sabit UUID'ler sayesinde seed tekrar çalıştırılınca kopya oluşmaz (idempotent).
 */
export interface DemoUser {
  id: string;
  email: string;
  password: string;
  fullName: string;
  role: 'USER' | 'ADMIN';
  walletId: string;
  accountNo: string;
  balanceMinor: number;
  walletStatus: 'ACTIVE' | 'CLOSED';
}

export const DEMO_USERS: DemoUser[] = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    email: 'admin@cuzdan.dev',
    password: 'Admin123!',
    fullName: 'Sistem Yöneticisi',
    role: 'ADMIN',
    walletId: '10000000-0000-4000-8000-000000000001',
    accountNo: 'CZ10000001',
    balanceMinor: 0,
    walletStatus: 'ACTIVE',
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    email: 'ayse@cuzdan.dev',
    password: 'Demo1234!',
    fullName: 'Ayşe Yılmaz',
    role: 'USER',
    walletId: '10000000-0000-4000-8000-000000000002',
    accountNo: 'CZ10000002',
    balanceMinor: 500_000, // 5.000,00 TL
    walletStatus: 'ACTIVE',
  },
  {
    id: '00000000-0000-4000-8000-000000000003',
    email: 'mehmet@cuzdan.dev',
    password: 'Demo1234!',
    fullName: 'Mehmet Demir',
    role: 'USER',
    walletId: '10000000-0000-4000-8000-000000000003',
    accountNo: 'CZ10000003',
    balanceMinor: 125_050, // 1.250,50 TL
    walletStatus: 'ACTIVE',
  },
  {
    id: '00000000-0000-4000-8000-000000000004',
    email: 'zeynep@cuzdan.dev',
    password: 'Demo1234!',
    fullName: 'Zeynep Kaya',
    role: 'USER',
    walletId: '10000000-0000-4000-8000-000000000004',
    accountNo: 'CZ10000004',
    balanceMinor: 20_000, // 200,00 TL
    walletStatus: 'CLOSED', // "alıcı hesap kapalı" telafi senaryosu için
  },
];
