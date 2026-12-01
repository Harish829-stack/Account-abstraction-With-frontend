import { Global, Inject, Injectable, Module, OnModuleDestroy } from "@nestjs/common";
import { EventBus, createEventBus } from "./event-bus";
import { EventsAdminController, EventsController } from "./events.controller";

@Injectable()
class EventBusLifecycle implements OnModuleDestroy {
  constructor(@Inject(EventBus) private readonly bus: EventBus) {}

  async onModuleDestroy(): Promise<void> {
    await this.bus.close();
  }
}

/** Global so any service can publish status changes without wiring imports everywhere. */
@Global()
@Module({
  controllers: [EventsController, EventsAdminController],
  providers: [{ provide: EventBus, useFactory: () => createEventBus() }, EventBusLifecycle],
  exports: [EventBus]
})
export class EventsModule {}
