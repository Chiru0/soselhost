'use client';

import { Sidebar } from '@/components/dashboard/sidebar';
import { cn } from '@/lib/utils';
import { ReactNode } from 'react';

export default function DashboardLayout({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-screen bg-background">
      <Sidebar />
      <main className={cn('lg:pl-64 transition-all duration-200', 'min-h-screen')}>
        <div className="p-6 lg:p-8">
          {children}
        </div>
      </main>
    </div>
  );
}